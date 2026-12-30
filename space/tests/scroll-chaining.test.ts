import { describe, expect, test } from "bun:test";
import { readSourceConcat } from "./sourceText";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "..");
const app = readSourceConcat("client/src/App.tsx", "client/src/types.ts", "client/src/lib", "client/src/components", "client/src/panels");
const md = readFileSync(join(root, "space/client/src/markdown.tsx"), "utf8");

// Wheel chaining: nested scroll areas (md preview, tables, code blocks,
// lists) must NOT use overscroll-contain — it traps the wheel when the
// inner area has nothing to scroll (e.g. hovering preview text or a
// table with no vertical overflow) and blocks chain-scrolling to the
// outer container at the boundary. Only modal dialogs / fixed tooltip
// keep contain so the page behind them does not scroll.
describe("scroll chaining", () => {
  test("overscroll-contain only on modal/fixed containers", () => {
    for (const src of [app, md]) {
      for (const line of src.split("\n")) {
        if (line.includes("overscroll-contain")) {
          expect(
            line.includes("max-h-[85dvh]") ||
              line.includes("max-h-[92dvh]") ||
              line.includes("fixed z-[100]") ||
              // Dialog internal content area (fixed header/buttons,
              // scrollbar only inside): min-h-0 flex-1 overflow-y-auto.
              (line.includes("min-h-0") && line.includes("flex-1") && line.includes("overflow-y-auto")),
          ).toBe(true);
        }
      }
    }
  });
  test("markdown table wrapper chains vertically", () => {
    const tableLine = md
      .split("\n")
      .find((l) => l.includes("overflow-x-auto") && l.includes("border"));
    expect(tableLine).toBeDefined();
    expect(tableLine).not.toContain("overscroll-contain");
  });
});
