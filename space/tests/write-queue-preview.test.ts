// Write-queue flush preview contract tests.
//
// The owner asked to see WHAT will land before flushing: clicking the
// 待落盘计数 chip opens a dialog listing each queued op (kind, target
// file, summary, enqueue time, status) with 立即落盘 + 关闭 inside,
// while the existing inline 立即落盘 button stays. Target
// derivation and item construction are pure functions in
// serverLogic.ts and are exercised directly; actions.ts/App.tsx
// wiring (which cannot be imported here — space SDK tarball) is
// pinned by text assertions — above all that the preview action
// never returns payloadJson/batchId/token.
import { describe, expect, test } from "bun:test";
import { readSourceConcat } from "./sourceText";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildWriteQueuePreviewItem,
  writeQueuePreviewTarget,
} from "../server/src/serverLogic.ts";

const ACTIONS = readSourceConcat("server/src/actions.ts", "server/src/actions", "server/src/domain");
const APP = readSourceConcat("client/src/App.tsx", "client/src/types.ts", "client/src/lib", "client/src/components", "client/src/panels");
const GUIDE_ZH = readFileSync(join(import.meta.dir, "../../GUIDE.zh-CN.md"), "utf8");
const GUIDE_EN = readFileSync(join(import.meta.dir, "../../GUIDE.en.md"), "utf8");

const previewTarget = (kind: string, payload: Record<string, unknown>) =>
  writeQueuePreviewTarget({ kind, payloadJson: JSON.stringify(payload) });

describe("write-queue preview target derivation (real function)", () => {
  test("file ops target their path, never the content", () => {
    expect(previewTarget("save-file", { path: "~/MEMORY.md", content: "secret" })).toBe("~/MEMORY.md");
    expect(previewTarget("delete-file", { path: "~/memory/topics/x.md" })).toBe("~/memory/topics/x.md");
  });
  test("delete-lines dedupes stage/item paths and truncates long lists", () => {
    expect(
      previewTarget("delete-lines", {
        stages: [{ path: "~/a.md" }, { path: "~/b.md" }],
        items: [{ path: "~/a.md" }, { path: "~/c.md" }, { path: "~/d.md" }],
      }),
    ).toBe("~/a.md、~/b.md、~/c.md 等 4 个文件");
  });
  test("fixed-file sync ops target their real home file", () => {
    expect(previewTarget("whitelist-sync", { entries: [] })).toContain("restriction-whitelist.json");
    expect(previewTarget("pending-mirror", { count: 1 })).toContain("pending-push.json");
    expect(previewTarget("evidence-card-setting", { enabled: true })).toContain("evidence-card.json");
    expect(previewTarget("praise-memory-setting", { enabled: false })).toContain("praise-memory.json");
    expect(previewTarget("inventory-scope-setting", { entries: [] })).toContain("inventory-scope.json");
    expect(previewTarget("hook-toggle", { hookId: "memory-architecture-audit" })).toBe(
      "~/hooks/definitions/memory-architecture-audit.json",
    );
    expect(previewTarget("delete-backups", { names: ["a.bak", "b.bak", "c.bak", "d.bak"] })).toContain("等 4 个备份");
  });
  test("corrupt payload still previews by summary, target empty", () => {
    expect(writeQueuePreviewTarget({ kind: "save-file", payloadJson: "{nope" })).toBe("");
  });
});

describe("preview item construction (real function)", () => {
  const fmt = (d: Date) => d.toISOString();
  const row = (over: Record<string, unknown> = {}) => ({
    id: 7,
    kind: "save-file",
    payloadJson: JSON.stringify({ path: "~/MEMORY.md", content: "secret" }),
    summary: "保存 ~/MEMORY.md",
    status: "pending",
    error: "",
    attempts: 0,
    createdAt: new Date("2026-12-29T01:00:00Z"),
    updatedAt: new Date("2026-12-29T02:00:00Z"),
    ...over,
  });
  test("pending item: labels, target, no payload/token leak", () => {
    const item = buildWriteQueuePreviewItem(row(), fmt);
    expect(item.kindLabel).toBe("保存文件");
    expect(item.statusLabel).toBe("待落盘");
    expect(item.target).toBe("~/MEMORY.md");
    expect(item.superseded).toBe(false);
    expect(item.cancelledKind).toBe("");
    expect(item.enqueuedAt).toBe("2026-12-29T01:00:00.000Z");
    expect(Object.keys(item)).not.toContain("payloadJson");
    expect(Object.keys(item)).not.toContain("batchId");
    expect(Object.keys(item)).not.toContain("token");
    expect(JSON.stringify(item)).not.toContain("secret");
  });
  test("failed item keeps its error and failed label", () => {
    const item = buildWriteQueuePreviewItem(
      row({ status: "failed", error: "冲突：文件已变化", attempts: 2 }),
      fmt,
    );
    expect(item.statusLabel).toBe("落盘失败（保留重试）");
    expect(item.error).toBe("冲突：文件已变化");
    expect(item.superseded).toBe(false);
    expect(item.cancelledKind).toBe("");
  });
  test("readonly cancelled: explicit kind, not superseded", () => {
    const item = buildWriteQueuePreviewItem(
      row({ status: "cancelled", error: "只读脚本不可落盘：~/hooks/scripts/x.sh" }),
      fmt,
    );
    expect(item.statusLabel).toBe("已取消（只读不可落盘）");
    expect(item.cancelledKind).toBe("readonly");
    expect(item.superseded).toBe(false);
  });
  test("praise superseded: explicit kind + friendly error", () => {
    const item = buildWriteQueuePreviewItem(
      row({
        kind: "praise-memory-setting",
        payloadJson: JSON.stringify({ enabled: true }),
        status: "cancelled",
        error: "superseded by newer praise setting",
      }),
      fmt,
    );
    expect(item.statusLabel).toBe("已取消（被更新的夸奖开关取代）");
    expect(item.cancelledKind).toBe("superseded");
    expect(item.superseded).toBe(true);
    expect(item.error).toContain("已被更新的夸奖记忆开关设置取代");
  });
  test("superseded-by-queued: explicit kind, original reason kept", () => {
    const item = buildWriteQueuePreviewItem(
      row({
        status: "cancelled",
        error: "已有更新排队，旧载荷不再重试（原失败原因：落盘超时）",
      }),
      fmt,
    );
    expect(item.statusLabel).toBe("已取消（已有更新排队，旧载荷不再重试）");
    expect(item.cancelledKind).toBe("superseded-by-queued");
    expect(item.superseded).toBe(true);
    expect(item.error).toContain("原失败原因：落盘超时");
  });
});

describe("listWriteQueue action (source pinned)", () => {
  test("owner-only, read-only, excludes done, leaks no payload/token", () => {
    const start = ACTIONS.indexOf("listWriteQueue: defineAction({");
    expect(start).toBeGreaterThan(-1);
    const block = ACTIONS.slice(start, ACTIONS.indexOf("flushWriteQueue: defineAction({", start));
    expect(block).toContain("isOwner(ctx)");
    // Done excluded in the query itself (non-done statuses only),
    // so done history cannot push pending ops out of the window;
    // limit+1 fetch reports truncation via capped.
    expect(block).toContain("inArray(schema.writeQueue.status, [");
    expect(block).toContain(".limit(501)");
    expect(block).toContain("capped");
    // Latest first so newest pending never falls off the 500 limit
    // behind done history; reversed back to enqueue order for display.
    expect(block).toContain(".orderBy(desc(schema.writeQueue.id))");
    expect(block).toContain(".reverse()");
    expect(block).not.toContain("payloadJson:");
    expect(block).not.toContain("batchId:");
    expect(block).not.toContain("token:");
    // Preview item shape: kind/target/summary/enqueuedAt/status.
    for (const field of ["kindLabel", "target", "summary", "enqueuedAt", "statusLabel"]) {
      expect(ACTIONS).toContain(field);
    }
  });
  test("action count stays in sync with the guides (38)", () => {
    const count = (ACTIONS.match(/^ {2}[a-zA-Z]+: defineAction\(\{/gm) ?? []).length;
    expect(count).toBe(38);
    expect(GUIDE_ZH).toContain("共 38 个");
    expect(GUIDE_ZH).toContain("`listWriteQueue`");
    expect(GUIDE_EN).toContain("Actions (38,");
    expect(GUIDE_EN).toContain("`listWriteQueue`");
  });
});

describe("preview dialog UI (source pinned)", () => {
  test("count chip opens the dialog; inline flush button remains", () => {
    expect(APP).toContain("查看待落盘内容");
    expect(APP).toContain("WriteQueuePreviewDialog");
    expect(APP).toContain("api.listWriteQueue({})");
    // Existing inline 立即落盘 next to the chip is kept.
    expect(APP).toContain('aria-label="立即落盘写队列"');
  });
  test("dialog lists per-op fields with flush + close in the footer", () => {
    const start = APP.indexOf("function WriteQueuePreviewDialog(");
    expect(start).toBeGreaterThan(-1);
    const block = APP.slice(start, APP.indexOf("\nfunction patchStoppedRuns(", start));
    for (const field of ["item.kindLabel", "item.target", "item.summary", "item.enqueuedAt", "item.statusLabel"]) {
      expect(block).toContain(field);
    }
    expect(block).toContain("立即落盘");
    expect(block).toContain("关闭");
    // Title counts only non-cancelled ops; the explanation covers
    // superseded cancellations; error colour is failed=accent,
    // cancelled=dim (never dress terminal history as failure).
    expect(block).toContain('items.filter((i) => i.status !== "cancelled")');
    expect(block).toContain("superseded");
    expect(block).toContain('item.status === "failed"');
    expect(block).toContain('"var(--accent)"');
    expect(block).toContain('"var(--dim)"');
    // 落盘后重拉: queue counts moving while open refetches the list.
    expect(block).toContain("queueCounts");
    expect(block).toContain("preview.refetch()");
    expect(block).toContain('aria-label="待落盘内容预览"');
  });
});

describe("audit warnings dialog UI (source pinned)", () => {
  test("warnings not inline; badge opens dialog, clean shows 审计通过", () => {
    expect(APP).toContain("AuditWarningsDialog");
    expect(APP).toContain("查看审计告警详情");
    // Dialog aria-label follows state via auditStatusCopy (warnings /
    // degraded / both); actual labels are behavior-tested in
    // audit-refresh-and-dialog-scroll.test.ts.
    expect(APP).toContain("aria-label={copy.dialogAriaLabel}");
    expect(APP).toContain('"审计告警与验证不完整详情"');
    expect(APP).toContain('"审计通过"');
    expect(APP).not.toContain("data.auditWarnings.map((w) => (\n            <li key={w}>");
  });
});
