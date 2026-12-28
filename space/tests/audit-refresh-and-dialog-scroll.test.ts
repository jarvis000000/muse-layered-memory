import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import React from "react";
import { renderToString } from "react-dom/server";
import {
  AUDIT_DIALOG_Z_INDEX,
  AuditWarningsDialog,
  CONFIRM_DIALOG_Z_INDEX,
  ConfirmDialog,
  TaskDetailDialog,
  auditDialogStaysOpen,
  groupSessions,
  patchOverviewFromRunsPoll,
  refreshMemoryArgs,
  type Overview,
  type Run,
  type RunsPoll,
} from "../client/src/App.tsx";

const actions = readFileSync(new URL("../server/src/actions.ts", import.meta.url), "utf8");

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
    expect(actions).toContain('appStateSet(ctx, "audit_state"');
    expect(actions).toContain("auditDegradedReasons: z.array(z.string()),\n      snapshotAt: z.string(),");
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
