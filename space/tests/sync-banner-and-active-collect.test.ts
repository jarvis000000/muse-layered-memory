import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "..");
const app = readFileSync(join(root, "space/client/src/App.tsx"), "utf8");
const actions = readFileSync(join(root, "space/server/src/actions.ts"), "utf8");

describe("sync banner lifecycle", () => {
  test("derived from polled runs, auto-dismisses, failure dismissible", () => {
    expect(app).toContain("function SyncBanner");
    expect(app).toContain('r.kind === "refresh" && r.status === "running"');
    expect(app).toContain("setTimeout(() => setShowDone(false), 4000)");
    expect(app).toContain("关闭同步提示");
    expect(app).not.toContain("data.snapshotSyncing || data.refreshError");
  });
  test("historical failed refresh does not banner on open", () => {
    // Only a failure observed transitioning in this session shows;
    // the old derivation from the latest historical failed run is gone.
    expect(app).toContain("observedFailure");
    expect(app).not.toContain(
      'latestRefresh?.status === "failed" && latestRefresh.summary\n        ? `同步失败',
    );
  });
  test("auto-sync unchanged falls through to wake fallback", () => {
    expect(actions).toContain("imported.ok && !imported.unchanged");
    expect(actions).toContain("unchanged is NOT success here");
  });
  test("server never persists in-progress text as refreshError", () => {
    expect(actions).not.toContain(
      'setRefreshError(\n        ctx,\n        "正在同步最新记忆',
    );
    expect(actions).toContain('refreshError.includes("正在同步最新记忆")');
  });
});

describe("click sync compares fingerprints, never age", () => {
  test("equal fingerprint = already latest + force option, no wake", () => {
    expect(actions).toContain("当前已是最新（指纹一致）");
    expect(actions).toContain("upToDate: true");
    expect(actions).toContain("result.fingerprint === stored.fingerprint");
    expect(actions).toContain("force: z.boolean().default(false)");
    expect(app).toContain("强制重新同步");
    expect(app).toContain("r.upToDate");
    expect(app).toContain("api.refreshMemory({ mode: \"manual\", force })");
  });
  test("different fingerprint imports collected; missing/failed wakes", () => {
    expect(actions).toContain("imported.ok && !imported.unchanged");
    expect(actions).toContain("脚本快照缺失/导入失败，当场重采真实数据再导入");
    expect(actions).toContain("强制重新同步快照：当场重采真实数据再导入");
  });
  test("no 5-minute age rule anywhere in sync path", () => {
    expect(actions).not.toContain("capturedAt 在 5 分钟内");
    expect(actions).not.toContain("超过 5 分钟");
    expect(app).not.toContain("5 分钟");
    expect(actions).not.toContain("零 AI 导入失败");
  });
  test("docs carry the same wording", () => {
    for (const doc of ["GUIDE.zh-CN.md", "README.md"]) {
      const text = readFileSync(join(root, doc), "utf8");
      expect(text).toContain("指纹一致");
      expect(text).toContain("强制重新同步");
      expect(text).not.toContain("超 5 分钟");
      expect(text).not.toContain("零 AI 导入");
    }
    const en = readFileSync(join(root, "GUIDE.en.md"), "utf8");
    expect(en).toContain("already latest (fingerprint match)");
    expect(en).toContain("force-re-sync");
    expect(en).not.toContain("within 5 minutes");
    expect(en).not.toContain("zero-AI import");
  });
});
