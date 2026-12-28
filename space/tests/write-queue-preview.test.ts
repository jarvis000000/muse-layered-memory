// Write-queue flush preview contract tests.
//
// The owner asked to see WHAT will land before flushing: clicking the
// 待落盘计数 chip opens a dialog listing each queued op (kind, target
// file, summary, enqueue time, status) with 立即落盘 + 关闭 inside,
// while the existing inline 立即落盘 button stays. actions.ts/App.tsx
// cannot be imported here (space SDK tarball), so the target
// derivation is mirrored as a pure function and both sources are
// pinned by text assertions — above all that the preview action
// never returns payloadJson/batchId/token.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ACTIONS = readFileSync(
  join(import.meta.dir, "../server/src/actions.ts"),
  "utf8",
);
const APP = readFileSync(join(import.meta.dir, "../client/src/App.tsx"), "utf8");
const GUIDE_ZH = readFileSync(join(import.meta.dir, "../../GUIDE.zh-CN.md"), "utf8");
const GUIDE_EN = readFileSync(join(import.meta.dir, "../../GUIDE.en.md"), "utf8");

/** Mirror of writeQueuePreviewTarget's per-kind derivation. */
function previewTarget(kind: string, payload: Record<string, unknown>): string {
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const list = (paths: string[]) => {
    const uniq = [...new Set(paths.filter(Boolean))];
    if (uniq.length === 0) return "";
    if (uniq.length <= 3) return uniq.join("、");
    return `${uniq.slice(0, 3).join("、")} 等 ${uniq.length} 个文件`;
  };
  switch (kind) {
    case "save-file":
    case "delete-file":
      return str(payload.path);
    case "delete-lines": {
      const stages = Array.isArray(payload.stages) ? payload.stages : [];
      const items = Array.isArray(payload.items) ? payload.items : [];
      return list([
        ...stages.map((st) =>
          st && typeof st === "object"
            ? str((st as Record<string, unknown>).path)
            : "",
        ),
        ...items.map((it) =>
          it && typeof it === "object"
            ? str((it as Record<string, unknown>).path)
            : "",
        ),
      ]);
    }
    case "delete-backups": {
      const names = Array.isArray(payload.names)
        ? payload.names.filter((n): n is string => typeof n === "string")
        : [];
      const shown = names.slice(0, 3).join("、");
      const suffix = names.length > 3 ? ` 等 ${names.length} 个备份` : "";
      return `~/workspace/memory-tools/backups/${shown ? `（${shown}${suffix}）` : ""}`;
    }
    case "hook-toggle":
      return str(payload.hookId)
        ? `~/hooks/definitions/${str(payload.hookId)}.json`
        : "~/hooks/definitions/";
    case "whitelist-sync":
      return "~/workspace/memory-tools/restriction-whitelist.json";
    case "pending-mirror":
      return "~/workspace/memory-tools/pending-push.json";
    case "evidence-card-setting":
      return "~/workspace/memory-tools/evidence-card.json";
    case "praise-memory-setting":
      return "~/workspace/memory-tools/praise-memory.json";
    case "inventory-scope-setting":
      return "~/workspace/memory-tools/inventory-scope.json";
    default:
      return "";
  }
}

describe("write-queue preview target derivation (mirror)", () => {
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
