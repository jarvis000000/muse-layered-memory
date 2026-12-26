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

describe("click sync actively collects real data", () => {
  test("dispatch checks fingerprint freshness, 5-minute rule", () => {
    expect(actions).toContain("点击同步=主动采集真实数据");
    expect(actions).toContain("capturedAt 在 5 分钟内");
    expect(actions).toContain("当场运行采集器重采真实数据");
    expect(actions).not.toContain("零 AI 导入失败");
    expect(app).not.toContain("零 AI 优先");
  });
  test("docs carry the same wording", () => {
    for (const doc of ["GUIDE.zh-CN.md", "README.md"]) {
      const text = readFileSync(join(root, doc), "utf8");
      expect(text).toContain("主动采集真实数据");
      expect(text).not.toContain("零 AI 导入");
    }
    const en = readFileSync(join(root, "GUIDE.en.md"), "utf8");
    expect(en).toContain("actively collects real data");
    expect(en).not.toContain("zero-AI import");
  });
});
