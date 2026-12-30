import { describe, expect, test } from "bun:test";
import { readSourceConcat } from "./sourceText";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "..");
const app = readSourceConcat("client/src/App.tsx", "client/src/types.ts", "client/src/lib", "client/src/components", "client/src/panels");

// Scroll positions must not crosstalk: each panel category and each
// file remembers its own place; preview and editor are separate;
// programmatic restore never reports a clamped value back.
describe("scroll position isolation", () => {
  test("panel scroll is per-category, not one shared value", () => {
    expect(app).toContain("panelScroll = useRef(new Map<string, number>())");
    expect(app).toContain("panelScroll.current.get(category) ?? 0");
    expect(app).toContain("panelScroll.current.set(category, y)");
    expect(app).not.toContain("panelScroll.current = 0");
    expect(app).not.toContain("panelScroll.current = y");
  });
  test("FilePanel remounts per file category (key={category})", () => {
    // File categories all render through the same FilePanel branch, so
    // without a category key React reuses the instance across switches:
    // useScrollRestore keeps the previous category's start position and
    // searchedRef leaks. key={category} forces a fresh mount whose
    // initialScroll comes from that category's own saved position.
    const filePanel = app.match(/<FilePanel\s+key=\{category\}/g) ?? [];
    expect(filePanel.length).toBe(1);
    // The keyed FilePanel must receive the per-category saved scroll.
    const branch = app.slice(app.indexOf("<FilePanel"));
    expect(branch).toContain(
      "initialScroll={panelScroll.current.get(category) ?? 0}",
    );
    expect(branch).toContain("panelScroll.current.set(category, y)");
  });
  test("every category panel is keyed by category", () => {
    // Switching categories must never reuse a panel instance (and its
    // scroll container / restore state) from the previous category.
    for (const panel of [
      "HookPanel",
      "BackupsPanel",
      "InventoryPanel",
      "RestrictPanel",
      "WhitelistPanel",
      "AboutPanel",
      "RunsPanel",
      "FilePanel",
    ]) {
      const keyed = new RegExp(`<${panel}\\s+key=\\{category\\}`);
      expect(app).toMatch(keyed);
    }
  });
  test("detail scroll is per-file", () => {
    expect(app).toContain("detailScroll.current.get(scrollKey) ?? 0");
    expect(app).toContain("`file:${view.path}`");
  });
  test("preview and editor keep separate positions", () => {
    expect(app).toContain("const previewScroll = useRef(initialScroll)");
    expect(app).toContain("const editScroll = useRef(0)");
    // Edit container (overflow-hidden) scroll must not be reported.
    expect(app).toContain('if (mode !== "preview" || restoringScroll.current) return;');
  });
  test("restore waits for content and does not report clamped value", () => {
    expect(app).toContain("previewRestored");
    expect(app).toContain("if (!restoring.current) onScrollChange");
  });
});
