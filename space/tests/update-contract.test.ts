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

  test("no two-step pull / divergence; copy-prompt update, no auto-dispatch", () => {
    expect(actions).not.toContain("pullUpdate");
    expect(actions).not.toContain("resolveDivergence");
    // The pending-push auto-dispatch handoff is gone: the owner
    // copies the prompt from About and pastes it into the main chat.
    expect(actions).not.toContain("requestMainChatUpdate");
    expect(actions).not.toContain("enqueueMainChatUpdate");
    expect(actions).toContain("getUpdatePrompt");
    expect(actions).toContain("loadMainChatUpdatePrompt");
    expect(client).toContain("复制更新提示词");
    expect(client).toContain("去主聊天粘贴");
    expect(client).toContain("有更新");
    expect(client).not.toContain("requestMainChatUpdate");
    // Legacy queued update-main-chat rows are never claimable and
    // never re-queued by the sweep / pending-push enqueue.
    expect(actions).toContain('r.kind !== "update-main-chat"');
    expect(actions).toContain('if (run.kind === "update-main-chat") return null;');
  });

  test("update prompt: change list first, confirm, backup, preserve, verify", () => {
    const start = actions.indexOf("function buildMainChatUpdatePrompt");
    const body = actions.slice(
      start,
      actions.indexOf("async function loadMainChatUpdatePrompt", start),
    );
    expect(body).toContain("先展示变更清单等我确认");
    expect(body).toContain("等我在主聊天回复确认");
    expect(body).toContain("先备份、验证备份再动手");
    expect(body).toContain("保留本地修改");
    expect(body).toContain("绝不覆盖记忆数据");
    expect(body).toContain("部署后验证，验证通过才写版本戳");
    expect(body).toContain("不要自行推送");
    // The old direct-execute instruction must not come back.
    expect(body).not.toContain("不要只报告清单等我再确认");
  });

  test("saveUpdateCheckResult never backfills the old stamp (|| prev)", () => {
    const start = actions.indexOf("saveUpdateCheckResult: defineAction({");
    const body = actions.slice(start, actions.indexOf("refreshMemory: defineAction({", start));
    expect(body).not.toMatch(/args\.\w+ \|\| prev\./);
    expect(body).toContain("schemeCommit: args.schemeCommit,");
    expect(body).toContain("schemeVersion: args.schemeVersion,");
  });

  test("retiredCustom is import-validation only; writes use current scope", () => {
    expect(actions).toContain("async function loadWritableScopeEntries");
    // save / delete / delete-lines authorize against the writable
    // scope (static unremoved + state.added), never the validation
    // scope that carries retiredCustom grace entries.
    const writableUses =
      actions.split("await loadWritableScopeEntries(ctx)").length - 1;
    expect(writableUses).toBe(3);
    for (const fn of ["saveFile: defineAction({", "deleteFile: defineAction({", "deleteRestrictionLines: defineAction({"]) {
      const start = actions.indexOf(fn);
      expect(start).toBeGreaterThan(-1);
      const block = actions.slice(start, start + 6000);
      expect(block).toContain("loadWritableScopeEntries");
      expect(block).not.toContain("loadEffectiveScopeEntries");
    }
  });

  test("readBackupFile receives scopeEntries (custom sourcePath resolves)", () => {
    expect(actions).toContain("Contracts.readBackupFile, {");
    const start = actions.indexOf("Contracts.readBackupFile, {");
    expect(actions.slice(start, start + 400)).toContain(
      "scopeEntries: await loadEffectiveScopeEntries(ctx)",
    );
    expect(privileged).toContain("readBackupFile: async ({ name, scopeEntries })");
    expect(privileged).toContain("listManagedFiles(home, scopeEntries)");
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

  test("About reads local stamp and overrides stale persisted state", () => {
    expect(actions).toContain("refreshRepoStateFromStamp");
    expect(actions).toContain("Contracts.readSchemeVersion");
    expect(actions).toContain("privileged: [Contracts.readSchemeVersion]");
    // Valid stamp overrides; failed read keeps persisted state.
    expect(actions).toContain("if (!stamp.ok || !stamp.commit) return state;");
    expect(privileged).toContain("readSchemeVersion: async ()");
    expect(privileged).toContain("workspace/memory-tools/scheme-version.json");
  });

  test("update-check dedupe takes latest running (orderBy desc)", () => {
    const start = actions.indexOf("async function startUpdateCheckWake");
    const body = actions.slice(start, actions.indexOf("function buildMainChatUpdatePrompt", start));
    expect(body).toContain(".orderBy(desc(schema.taskRuns.id))");
    expect(body).toContain("latestOther");
    expect(body).not.toContain(".orderBy(schema.taskRuns.id)");
  });

  test("truncated metadata never backfills old full text", () => {
    // saveSnapshot files branch guard (backups already had it).
    expect(actions).toContain("old && !f.truncated && f.contentHash");
    // Incremental import: truncated file/backup content stays empty.
    expect(actions).toContain('f.changed ? f.content : f.truncated ? ""');
    expect(actions).toContain('b.changed ? b.content : b.truncated ? ""');
  });

  test("broken .git successful fallback is not classified as failure", () => {
    expect(privileged).toContain("brokenGitNote");
    expect(privileged).toContain("已忽略损坏的 .git，回退版本戳比对");
    const collector = read("space/tools/collect_memory_snapshot.py");
    expect(collector).toContain("broken_git_note");
    expect(collector).toContain("已忽略损坏的 .git，回退版本戳比对");
  });

  test("action count is 36", () => {
    expect(actions.split("defineAction({").length - 1).toBe(36);
  });
});
