import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const app = readFileSync(new URL("../client/src/App.tsx", import.meta.url), "utf8");
const actions = readFileSync(new URL("../server/src/actions.ts", import.meta.url), "utf8");

describe("audit badge freshness", () => {
  test("open always imports newest collect", () => {
    expect(actions).toContain("Always try the newest script collect on open");
    expect(actions).not.toContain("if (!snapshot || snapshotAgeMs(snapshot.capturedAt) > 1800_000) {\n    const imported");
  });
  test("getRuns carries audit slice and client patches it", () => {
    expect(actions).toContain('appStateSet(ctx, "audit_state"');
    expect(actions).toContain("auditWarnings: z.array(z.string()),\n      snapshotAt: z.string(),");
    expect(app).toContain("auditWarnings: polled.auditWarnings");
  });
  test("audit dialog has re-audit refresh button", () => {
    expect(app).toContain("重新审计/刷新");
    expect(app).toContain("onRefresh={() => sync.mutate(false)}");
  });
});

describe("dialog fixed header internal scroll", () => {
  test("task detail header fixed, content scrolls", () => {
    expect(app).toContain('aria-label={`任务详情 ${detailSession.kindLabel}`}');
    const seg = app.slice(app.indexOf("任务详情 ${detailSession.kindLabel}"), app.indexOf("任务详情 ${detailSession.kindLabel}") + 900);
    expect(seg).toContain("flex max-h-[85dvh] w-full max-w-lg flex-col");
    expect(seg).toContain("shrink-0 flex-wrap items-center gap-2 px-4 pt-4");
    expect(app).toContain("scroll-thin mt-3 min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-4 pb-4");
  });
  test("confirm dialogs fixed title/buttons", () => {
    expect(app).not.toContain('max-w-sm overflow-y-auto overscroll-contain rounded-t-lg');
    expect(app).toContain("shrink-0 text-base font-medium md:text-sm\">{title}");
  });
});
