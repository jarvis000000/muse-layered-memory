import { describe, expect, test } from "bun:test";
import { readSourceConcat } from "./sourceText";
import { readFileSync } from "node:fs";
import React from "react";
import { renderToString } from "react-dom/server";
import {
  AUDIT_DIALOG_Z_INDEX,
  AuditWarningsDialog,
  AuditWarningsDialogContent,
  CONFIRM_DIALOG_Z_INDEX,
  ConfirmDialog,
  TaskDetailDialog,
  auditDialogStaysOpen,
  auditStatusCopy,
  groupSessions,
  patchOverviewFromRunsPoll,
  refreshMemoryArgs,
  type Overview,
  type Run,
  type RunsPoll,
} from "../client/src/App.tsx";

const actions = readSourceConcat("server/src/actions.ts", "server/src/actions", "server/src/domain");
const privileged = readSourceConcat("server/src/privileged.ts", "server/src/privileged");

function makeRun(partial: Partial<Run>): Run {
  return {
    id: 1,
    sessionId: "s1",
    kind: "audit",
    kindLabel: "运行记忆审计",
    input: "",
    status: "done",
    summary: "",
    pushToMain: false,
    pushedToMain: false,
    pushedAt: "",
    pushError: "",
    pushState: "none",
    pushAttempts: 0,
    createdAt: "12/28 09:00",
    finishedAt: "12/28 09:01",
    createdAtMs: 1_000,
    finishedAtMs: 2_000,
    ...partial,
  };
}

describe("audit badge freshness", () => {
  test("open always imports newest collect", () => {
    expect(actions).toContain("Always try the newest script collect on open");
    expect(actions).not.toContain("if (!snapshot || snapshotAgeMs(snapshot.capturedAt) > 1800_000) {\n    const imported");
  });
  test("getRuns carries audit slice (server)", () => {
    expect(actions).toContain("auditDegradedReasons: z.array(z.string()),\n      snapshotAt: z.string(),");
  });
  test("capturedAt gates: privileged import, validate, mirror NaN guard (review 3)", () => {
    // Privileged: invalid capturedAt rejected before the
    // unchanged/full-import verdict, so no garbage audit slice or
    // full payload crosses the channel.
    const gate = privileged.indexOf("if (!isValidCapturedAt(capturedAt))");
    expect(gate).toBeGreaterThan(-1);
    expect(gate).toBeLessThan(privileged.indexOf("const capturedMs = parseCapturedAtMs(capturedAt)"));
    // No lexicographic fallback judging a collect unchanged.
    expect(privileged).not.toContain("capturedAt <= sinceCapturedAt");
    // validateSnapshotData (agent push + merged candidate + load).
    const vStart = actions.indexOf("function validateSnapshotData(");
    const vSegment = actions.slice(vStart, actions.indexOf("async function loadSnapshotRow", vStart));
    expect(vSegment).toContain("if (!isValidCapturedAt(parsed.data.capturedAt))");
    // writeAuditMirrorCas delegates the decision to
    // planAuditMirrorCasWrite (behaviour-tested in
    // server-behavior.test.ts: drop-invalid / already-stored /
    // drop-newer-exists / write, incl. stored:false healing);
    // this pins only that the planner gates the CAS write.
    const mStart = actions.indexOf("async function writeAuditMirrorCas");
    const mSegment = actions.slice(mStart, actions.indexOf("async function setRefreshError", mStart));
    expect(mSegment).toContain('planAuditMirrorCasWrite(prev, mirror) !== "write"');
    expect(mSegment.indexOf("planAuditMirrorCasWrite")).toBeLessThan(
      mSegment.indexOf("appStateCasSet"),
    );
  });
  test("storeSnapshot refuses strictly-older rollback (review 5)", () => {
    const start = actions.indexOf("async function storeSnapshot(");
    const segment = actions.slice(start, actions.indexOf("async function importCollectedSnapshot", start));
    expect(segment).toContain("if (!isValidCapturedAt(parsed.capturedAt))");
    expect(segment).toContain(
      "isOlderCapturedAt(parsed.capturedAt, row.snapshot.capturedAt)",
    );
    expect(segment).toContain("stored: false");
    // Judged against the fresh row before the CAS write lands.
    expect(segment.indexOf("isOlderCapturedAt")).toBeLessThan(
      segment.indexOf("casWriteSnapshot("),
    );
    // Callers honour stored=false: import reports unchanged, the
    // agent push is rejected instead of ok.
    expect(actions).toContain("stored: storedSnapshot");
    expect(actions).toContain("if (!storedSnapshot)");
  });
  test("getRuns backfills go through CAS, never bare set (review 8)", () => {
    const start = actions.indexOf("getRuns: defineAction({");
    const segment = actions.slice(start, actions.indexOf("listWriteQueue: defineAction({", start));
    expect(segment).toContain("await writeAuditMirrorCas(ctx, auditState);");
    expect(segment).not.toContain('appStateSet(ctx, "audit_state"');
    // snapshot_version backfill (same hot path) is CAS too.
    const vStart = actions.indexOf("async function snapshotVersionOf");
    const vSegment = actions.slice(vStart, actions.indexOf("async function bumpSnapshotVersion", vStart));
    expect(vSegment).toContain('appStateCasSet(ctx, "snapshot_version", "", version)');
    expect(vSegment).not.toContain('appStateSet(ctx, "snapshot_version"');
  });
  test("refreshAuditMirror merges latest row content under its own CAS baseline", () => {
    // Behaviour of the planner itself is covered in
    // server-behavior.test.ts; this pins the wiring: plan against
    // the fresh row's parsed snapshot (never the import-start
    // `stored`), validate the merged candidate, CAS-write the
    // validated snapshot against that same row, mirror after CAS.
    const start = actions.indexOf("const refreshAuditMirror");
    const segment = actions.slice(
      start,
      actions.indexOf("if (fingerprintUpToDate", start),
    );
    expect(segment).toContain("planAuditMirrorRefresh(row.snapshot, result)");
    expect(segment).not.toContain("{ ...stored, hooks: result.hooks");
    expect(segment).toContain("validateSnapshotData(");
    expect(segment).toContain("plan.merged,");
    expect(segment).toContain(
      "casWriteSnapshot(ctx, row.stateJson, validated.snapshot)",
    );
    expect(segment.indexOf("casWriteSnapshot")).toBeLessThan(
      segment.indexOf("writeAuditMirrorCas(ctx, plan.mirror)"),
    );
    // Mirror-only branch also CAS-writes (no bare appStateSet race).
    expect(segment).not.toContain('appStateSet(ctx, "audit_state"');
  });
  test("privileged runAudit uses the collector-parity verdict, not exit code", () => {
    expect(privileged).toContain("auditVerdictFromRun(exitCode, output)");
    expect(privileged).not.toContain("ok: !err");
    // Collector parity: 30s budget, timeout inconclusive, no
    // can't-open-file pre-emption of audit content.
    expect(privileged).toContain("timeout: 30_000,");
    // Explicit --repo resolved from the stamp repoDir (archive
    // extract dir), ~ against the owner home, env pinned —
    // collector parity, residual env cannot redirect the audit.
    expect(privileged).toContain("resolveAuditRepoDir(home)");
    expect(privileged).toContain('"--repo", repoDir');
    expect(privileged).toContain("auditChildEnv(process.env, home, repoDir, integrityToken)");
    expect(privileged).not.toContain("can't open file|No such file");
  });
  test("client poll patch clears fixed warnings, keeps cache identity when unchanged", () => {
    const cached = {
      runs: [],
      writeQueue: { pending: 0, flushing: 0, failed: 0 },
      auditOk: false,
      auditWarnings: ["旧告警"],
      snapshotAt: "旧快照",
    } as unknown as Overview;
    const polled = {
      runs: [],
      writeQueue: { pending: 0, flushing: 0, failed: 0 },
      auditOk: true,
      auditWarnings: [],
      snapshotAt: "新快照",
    } as unknown as RunsPoll;
    const patched = patchOverviewFromRunsPoll(cached, polled);
    expect(patched).not.toBe(cached);
    expect(patched.auditOk).toBe(true);
    expect(patched.auditWarnings).toEqual([]);
    expect(patched.snapshotAt).toBe("新快照");
    // Same slice again: no new object, no re-render churn.
    expect(patchOverviewFromRunsPoll(patched, polled)).toBe(patched);
    // Empty polled snapshotAt falls back to the cached one.
    const noTime = { ...polled, auditWarnings: ["新告警"], snapshotAt: "" } as RunsPoll;
    expect(patchOverviewFromRunsPoll(patched, noTime).snapshotAt).toBe("新快照");
  });
});

describe("audit dialog re-audit refresh", () => {
  test("重新审计/刷新 goes through the force path, bypassing upToDate", () => {
    expect(refreshMemoryArgs("audit-dialog")).toEqual({ mode: "manual", force: true });
    // The plain sync button still fingerprint-checks first, and the
    // force-confirm is the same force path after the user agrees.
    expect(refreshMemoryArgs("sync-button")).toEqual({ mode: "manual", force: false });
    expect(refreshMemoryArgs("force-confirm")).toEqual({ mode: "manual", force: true });
  });
  test("confirm dialog stacks above the audit dialog", () => {
    expect(CONFIRM_DIALOG_Z_INDEX).toBeGreaterThan(AUDIT_DIALOG_Z_INDEX);
    const html = renderToString(
      React.createElement(ConfirmDialog, {
        title: "当前已是最新（指纹一致）",
        body: "是否强制重新同步？",
        confirmLabel: "强制重新同步",
        busy: false,
        onCancel: () => {},
        onConfirm: () => {},
      }),
    );
    expect(html).toContain(`z-index:${CONFIRM_DIALOG_Z_INDEX}`);
    expect(html).toContain('role="alertdialog"');
  });
  test("warnings clearing to zero closes the dialog, no 0条 empty state", () => {
    expect(auditDialogStaysOpen(true, 2)).toBe(true);
    expect(auditDialogStaysOpen(true, 0)).toBe(false);
    expect(auditDialogStaysOpen(false, 0)).toBe(false);
    expect(auditDialogStaysOpen(false, 3)).toBe(false);
    const html = renderToString(
      React.createElement(AuditWarningsDialog, {
        warnings: [],
        snapshotAt: "12/28 09:00",
        refreshing: false,
        onRefresh: () => {},
        onClose: () => {},
      }),
    );
    expect(html).toBe("");
  });
});

describe("audit degraded path (验证不完整）", () => {
  const renderDialog = (warnings: string[], degradedReasons: string[]) =>
    renderToString(
      React.createElement(AuditWarningsDialogContent, {
        warnings,
        degradedReasons,
        snapshotAt: "12/28 09:00",
        refreshing: false,
        onRefresh: () => {},
        onClose: () => {},
      }),
    );

  test("degraded-only dialog renders with degraded title/aria/close labels", () => {
    const html = renderDialog([], ["无仓库克隆，未做部署哈希比对"]);
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-label="审计验证不完整详情"');
    expect(html).toContain("审计验证不完整（降级）");
    expect(html).toContain('aria-label="关闭审计验证不完整详情"');
    expect(html).toContain("告警 0 条，但验证不完整");
    // Degraded reason is labelled as such, not a bare list item.
    expect(html).toContain("验证不完整（降级）：</span>无仓库克隆，未做部署哈希比对");
    expect(html).not.toContain("审计告警（");
    expect(html).not.toContain('aria-label="关闭审计告警"');
  });

  test("degraded-only keeps the dialog open; clearing both closes it", () => {
    // Degraded-only: no warnings, dialog still stays open.
    expect(auditDialogStaysOpen(true, 0, 2)).toBe(true);
    // Warnings fixed but still degraded (and vice versa): stays open.
    expect(auditDialogStaysOpen(true, 0, 1)).toBe(true);
    expect(auditDialogStaysOpen(true, 1, 0)).toBe(true);
    // Both cleared: closes; never-open stays closed either way.
    expect(auditDialogStaysOpen(true, 0, 0)).toBe(false);
    expect(auditDialogStaysOpen(false, 0, 2)).toBe(false);
    expect(auditDialogStaysOpen(false, 2, 2)).toBe(false);
    // Both-empty content renders nothing, degraded-only renders.
    expect(renderDialog([], [])).toBe("");
    expect(renderDialog([], ["降级原因"])).not.toBe("");
  });

  test("warnings + degraded coexist: badge/title/aria/Tip name both", () => {
    const copy = auditStatusCopy(false, 2, 1);
    expect(copy.badgeText).toBe("审计告警 2 条 · 验证不完整");
    expect(copy.badgeAriaLabel).toBe("查看审计告警与验证不完整详情，共 2 条告警");
    expect(copy.dialogTitle).toBe("审计告警（2 条）· 验证不完整（降级）");
    expect(copy.dialogAriaLabel).toBe("审计告警与验证不完整详情");
    expect(copy.dialogCloseLabel).toBe("关闭审计告警与验证不完整详情");
    expect(copy.tipText).toContain("当前有 2 条告警，且验证不完整（降级）");
    expect(copy.tipText).toContain("不算审计通过");
    // A stale auditOk=true must not hide either side.
    expect(auditStatusCopy(true, 2, 1).badgeText).toBe("审计告警 2 条 · 验证不完整");
    expect(auditStatusCopy(true, 0, 1).badgeText).toBe("审计验证不完整");
    expect(auditStatusCopy(true, 3, 0).badgeText).toBe("审计告警 3 条");
  });

  test("coexisting dialog labels degraded items apart from warnings", () => {
    const html = renderDialog(["路由引用失效：x.md"], ["无仓库克隆，未做部署哈希比对"]);
    expect(html).toContain("审计告警（1 条）· 验证不完整（降级）");
    expect(html).toContain('aria-label="审计告警与验证不完整详情"');
    expect(html).toContain('aria-label="关闭审计告警与验证不完整详情"');
    expect(html).toContain("除告警外，验证也不完整（降级）");
    expect(html).toContain("验证不完整（降级）：</span>无仓库克隆，未做部署哈希比对");
    // The warning itself carries no degraded label.
    expect(html).not.toContain("验证不完整（降级）：</span>路由引用失效");
    expect(html).toContain("路由引用失效：x.md");
    expect(html).not.toContain("告警 0 条");
  });

  test("single-state wording unchanged: warnings-only, degraded-only, clean", () => {
    const warningsOnly = auditStatusCopy(false, 3, 0);
    expect(warningsOnly.badgeText).toBe("审计告警 3 条");
    expect(warningsOnly.badgeAriaLabel).toBe("查看审计告警详情，共 3 条");
    expect(warningsOnly.dialogTitle).toBe("审计告警（3 条）");
    expect(warningsOnly.dialogAriaLabel).toBe("审计告警详情");
    expect(warningsOnly.dialogCloseLabel).toBe("关闭审计告警");
    expect(warningsOnly.tipText).toContain("当前有 3 条告警");
    expect(warningsOnly.tipText).not.toContain("验证不完整（降级）");

    const degradedOnly = auditStatusCopy(false, 0, 1);
    expect(degradedOnly.badgeText).toBe("审计验证不完整");
    expect(degradedOnly.badgeAriaLabel).toBe("查看审计验证不完整详情");
    expect(degradedOnly.dialogTitle).toBe("审计验证不完整（降级）");
    expect(degradedOnly.tipText).toContain("当前告警 0 条，但验证不完整（降级）");

    expect(auditStatusCopy(true, 0, 0).badgeText).toBe("审计通过");
    expect(auditStatusCopy(false, 0, 0).badgeText).toBe("审计未通过");
    expect(auditStatusCopy(null, 0, 0).badgeText).toBe("审计未知");

    const html = renderDialog(["唯一告警"], []);
    expect(html).toContain('aria-label="审计告警详情"');
    expect(html).toContain('aria-label="关闭审计告警"');
    expect(html).not.toContain("验证不完整");
  });
});

describe("dialog fixed header internal scroll", () => {
  test("task detail header fixed, content scrolls, failure not masked by cancelled", () => {
    const session = groupSessions([
      makeRun({ id: 1, status: "failed", summary: "审计执行失败原因" }),
      makeRun({ id: 2, status: "cancelled", summary: "已手动停止" }),
    ])[0]!;
    const html = renderToString(
      React.createElement(TaskDetailDialog, { detailSession: session, onClose: () => {} }),
    );
    expect(html).toContain("任务详情 运行记忆审计");
    expect(html).toContain("flex max-h-[85dvh] w-full max-w-lg flex-col");
    expect(html).toContain("shrink-0 flex-wrap items-center gap-2 px-4 pt-4");
    expect(html).toContain(
      "scroll-thin mt-3 min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-4 pb-4",
    );
    // Header chip reports the unrecovered failure, not 已停止.
    const header = html.slice(0, html.indexOf('aria-label="关闭任务详情"'));
    expect(header).toContain("失败");
    expect(header).not.toContain("已停止");
  });
  test("confirm dialog fixed title/buttons, body scrolls", () => {
    const html = renderToString(
      React.createElement(ConfirmDialog, {
        title: "确认标题",
        body: "很长的确认正文",
        confirmLabel: "确认",
        busy: false,
        onCancel: () => {},
        onConfirm: () => {},
      }),
    );
    expect(html).toContain("flex max-h-[85dvh] w-full max-w-sm flex-col");
    expect(html).not.toContain("max-w-sm overflow-y-auto");
    expect(html).toContain("shrink-0 text-base font-medium md:text-sm");
    expect(html).toContain("min-h-0 flex-1 overflow-y-auto overscroll-contain");
    expect(html).toContain("mt-4 flex shrink-0 items-center justify-end gap-2");
  });
});
