// Batch-2 contract: simplified update model + inventory fixes.
// pathPolicy behavior is imported directly; actions/client/privileged
// are source-pinned (they need the space runtime to execute).
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  effectiveInventoryScope,
  isRemovedDefaultPath,
  partitionSnapshotEntries,
  scopeGlobRegExp,
  validateCustomScopeEntry,
} from "../server/src/pathPolicy";

const root = join(import.meta.dir, "..", "..");
const read = (rel: string) => readFileSync(join(root, rel), "utf8");

describe("custom scope validation sync (TS side)", () => {
  test("ts-spaces zone and ancestors/subdirs rejected", () => {
    for (const p of [
      "~/workspace/ts-spaces/",
      "~/workspace/ts-spaces/memory-manager/",
      "~/workspace/ts-spaces/memory-manager/tools/",
      "~/workspace/memory-tools/sub/",
      "~/hooks/scripts/sub/",
    ]) {
      expect(validateCustomScopeEntry(p).ok).toBe(false);
    }
  });

  test(".MD accepted, hidden and default-covered rejected", () => {
    expect(validateCustomScopeEntry("~/notes/FOO.MD").ok).toBe(true);
    expect(validateCustomScopeEntry("~/notes/.hidden.md").ok).toBe(false);
    expect(validateCustomScopeEntry("~/memory/topics/foo.md").ok).toBe(false);
    expect(validateCustomScopeEntry("~/docs/").ok).toBe(false);
    expect(validateCustomScopeEntry("~/notes/a.md").ok).toBe(true);
  });
});

describe("removed-default writability", () => {
  test("pattern and file removals match, MEMORY.md excepted", () => {
    expect(
      isRemovedDefaultPath("~/memory/topics/a.md", ["memory/topics/*.md"]),
    ).toBe(true);
    expect(isRemovedDefaultPath("~/MEMORY.md", ["MEMORY.md"])).toBe(false);
    expect(isRemovedDefaultPath("~/memory/topics/a.md", [])).toBe(false);
    expect(scopeGlobRegExp("docs/**/*.md").test("docs/a.md")).toBe(true);
    expect(scopeGlobRegExp("docs/**/*.md").test("docs/x/y.md")).toBe(true);
    expect(
      scopeGlobRegExp("memory/????-??-??.md").test("memory/2026-12-26.md"),
    ).toBe(true);
  });
});

describe("snapshot import filtering", () => {
  test("out-of-scope entries dropped, rest kept (no whole rejection)", () => {
    const scope = effectiveInventoryScope(
      [{ path: "notes", kind: "dir" }],
      [],
    );
    const part = partitionSnapshotEntries(
      [
        { path: "~/MEMORY.md" },
        { path: "~/notes/a.md" },
        { path: "~/gone/custom.md" },
        { path: "~/notes/.hidden.md" },
      ],
      [
        { name: "MEMORY.md.20261226-100000.bak", sourcePath: "~/MEMORY.md" },
        { name: "evil.bak", sourcePath: "~/gone/custom.md" },
      ],
      scope,
    );
    expect(part.files.map((f) => f.path)).toEqual([
      "~/MEMORY.md",
      "~/notes/a.md",
    ]);
    expect(part.droppedFiles).toEqual([
      "~/gone/custom.md",
      "~/notes/.hidden.md",
    ]);
    expect(part.backups).toHaveLength(1);
    expect(part.droppedBackups).toEqual(["evil.bak"]);
  });
});

describe("simplified update model (source pins)", () => {
  const actions = read("space/server/src/actions.ts");
  const client = read("space/client/src/App.tsx");
  const privileged = read("space/server/src/privileged.ts");

  test("no two-step pull / divergence actions; main-chat handoff exists", () => {
    expect(actions).not.toContain("pullUpdate");
    expect(actions).not.toContain("resolveDivergence");
    expect(actions).toContain("requestMainChatUpdate");
    expect(actions).toContain("update-main-chat");
    expect(client).toContain("去主聊天更新");
    expect(client).toContain("有更新");
  });

  test("canonical stamp fields, no commitSha dispatch", () => {
    expect(actions).toContain("schemeCommit");
    expect(actions).toContain("schemeDeployedAt");
    expect(actions).toContain("schemeSource");
    expect(actions).not.toContain("schemeCommitSha:");
  });

  test("retired-custom grace window + import filter + write gate", () => {
    expect(actions).toContain("RETIRED_CUSTOM_WINDOW_MS");
    expect(actions).toContain("partitionSnapshotEntries");
    expect(actions).toContain("removedDefaultWriteError");
    expect(privileged).toContain("droppedEntries");
    expect(privileged).toContain("memory/materials");
    expect(privileged).toContain("自定义盘点范围");
  });

  test("action count is 35", () => {
    expect(actions.split("defineAction({").length - 1).toBe(35);
  });
});
