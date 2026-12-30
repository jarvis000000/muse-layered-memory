import { describe, expect, test } from "bun:test";
import { readSourceConcat } from "./sourceText";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import { renderToString } from "react-dom/server";
import {
  SyncBanner,
  currentSyncFailure,
  groupSessions,
  refreshMemoryArgs,
  sessionStatus,
  syncFailureFromRefreshError,
  syncFailureFromRun,
  type Run,
} from "../client/src/App.tsx";

const root = join(import.meta.dir, "..", "..");
const actions = readSourceConcat("server/src/actions.ts", "server/src/actions", "server/src/domain");

function makeRun(partial: Partial<Run>): Run {
  return {
    id: 1,
    sessionId: "s1",
    kind: "refresh",
    kindLabel: "同步记忆快照",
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

function bannerHtml(data: { runs: Run[]; refreshError: string; snapshotAt: string }): string {
  return renderToString(React.createElement(SyncBanner, { data }));
}

describe("sync banner lifecycle", () => {
  test("running refresh shows progress; historical failed run does not banner on open", () => {
    expect(
      bannerHtml({
        runs: [makeRun({ status: "running", finishedAtMs: 0 })],
        refreshError: "",
        snapshotAt: "12/28 08:00",
      }),
    ).toContain("正在同步最新记忆");
    // Only a failure observed transitioning in this session shows;
    // a historical failed run alone stays silent.
    expect(
      bannerHtml({
        runs: [makeRun({ status: "failed", summary: "旧失败" })],
        refreshError: "",
        snapshotAt: "",
      }),
    ).toBe("");
  });
  test("persisted refreshError banners and is dismissible; progress text never does", () => {
    const html = bannerHtml({
      runs: [],
      refreshError: "2026/12/28 09:00:00（Asia/Shanghai）同步没能启动",
      snapshotAt: "",
    });
    expect(html).toContain('role="alert"');
    expect(html).toContain("同步没能启动");
    expect(html).toContain("关闭同步提示");
    expect(
      bannerHtml({ runs: [], refreshError: "正在同步最新记忆…", snapshotAt: "" }),
    ).toBe("");
  });
  test("cancelled refresh does not mask a failure; later success supersedes it", () => {
    const refreshError = "2026/12/28 09:00:00（Asia/Shanghai）同步没能启动";
    const cancelled = makeRun({ id: 9, status: "cancelled", finishedAtMs: Date.UTC(2026, 11, 28, 2, 0, 0) });
    expect(bannerHtml({ runs: [cancelled], refreshError, snapshotAt: "" })).toContain(
      "同步没能启动",
    );
    // Overview cache lagging the runs poll: refreshError still set,
    // but a refresh finished successfully after it occurred.
    const doneAfter = makeRun({ id: 10, status: "done", finishedAtMs: Date.UTC(2026, 11, 28, 2, 0, 0) });
    expect(bannerHtml({ runs: [doneAfter], refreshError, snapshotAt: "" })).toBe("");
  });
  test("auto-sync unchanged falls through to wake fallback (server)", () => {
    expect(actions).toContain("imported.ok && !imported.unchanged");
    expect(actions).toContain("unchanged is NOT success here");
  });
  test("server never persists in-progress text as refreshError (server)", () => {
    expect(actions).not.toContain(
      'setRefreshError(\n        ctx,\n        "正在同步最新记忆',
    );
    expect(actions).toContain('refreshError.includes("正在同步最新记忆")');
  });
});

describe("sync banner dismissal is per failure instance, not error text", () => {
  test("same summary from a later failed run is a new instance", () => {
    const first = syncFailureFromRun(
      makeRun({ id: 1, status: "failed", summary: "唤醒失败", finishedAtMs: 10_000 }),
    )!;
    const second = syncFailureFromRun(
      makeRun({ id: 2, status: "failed", summary: "唤醒失败", finishedAtMs: 20_000 }),
    )!;
    expect(first.message).toBe(second.message);
    expect(first.key).not.toBe(second.key);
    // Dismissing the first instance must not swallow the second.
    const dismissedKey = first.key;
    const current = currentSyncFailure({
      syncing: false,
      refreshError: "",
      latestRefresh: makeRun({ id: 2, status: "failed", summary: "唤醒失败", finishedAtMs: 20_000 }),
      observedFailure: second,
    });
    expect(current?.key).toBe(second.key);
    expect(current?.key).not.toBe(dismissedKey);
  });
  test("refreshError identity is its occurrence time/run, not its text", () => {
    const a = syncFailureFromRefreshError(
      "2026/12/28 09:00:00（Asia/Shanghai）同步没能启动",
      undefined,
    )!;
    const b = syncFailureFromRefreshError(
      "2026/12/28 10:00:00（Asia/Shanghai）同步没能启动",
      undefined,
    )!;
    expect(a.key).not.toBe(b.key);
    expect(b.atMs - a.atMs).toBe(3_600_000);
    // The same occurrence re-polled keeps the same key, so a
    // dismissal of that instance holds — even as latestRefresh
    // moves on to a cancelled run.
    expect(
      syncFailureFromRefreshError(
        "2026/12/28 09:00:00（Asia/Shanghai）同步没能启动",
        undefined,
      )?.key,
    ).toBe(a.key);
    expect(
      syncFailureFromRefreshError(
        "2026/12/28 09:00:00（Asia/Shanghai）同步没能启动",
        makeRun({ id: 7, status: "cancelled" }),
      )?.key,
    ).toBe(a.key);
  });
  test("successful sync clears observed failure; cancelled does not", () => {
    const observed = syncFailureFromRun(
      makeRun({ id: 1, status: "failed", summary: "唤醒失败", finishedAtMs: 10_000 }),
    );
    const base = { syncing: false, refreshError: "", observedFailure: observed };
    expect(
      currentSyncFailure({ ...base, latestRefresh: makeRun({ id: 2, status: "done" }) }),
    ).toBeNull();
    // Cancelled newer refresh: earlier failure still current.
    expect(
      currentSyncFailure({ ...base, latestRefresh: makeRun({ id: 2, status: "cancelled" }) })?.key,
    ).toBe(observed?.key);
    // While syncing, no failure banners.
    expect(
      currentSyncFailure({ ...base, syncing: true, latestRefresh: makeRun({ id: 2, status: "running" }) }),
    ).toBeNull();
  });
});

describe("cancelled does not mask failed in session status", () => {
  const statuses = (...list: string[]) => list.map((status) => ({ status }));
  test("unrecovered failure wins over a later cancelled turn", () => {
    expect(sessionStatus(statuses("failed", "cancelled")).status).toBe("failed");
    expect(sessionStatus(statuses("done", "failed", "cancelled")).status).toBe("failed");
    const session = groupSessions([
      makeRun({ id: 1, kind: "audit", status: "failed", summary: "失败原因" }),
      makeRun({ id: 2, kind: "audit", status: "cancelled", summary: "已手动停止" }),
    ])[0]!;
    expect(session.status).toBe("failed");
    expect(session.statusTurn.summary).toBe("失败原因");
  });
  test("success recovers failure; cancelled after success stays cancelled", () => {
    expect(sessionStatus(statuses("failed", "done")).status).toBe("done");
    expect(sessionStatus(statuses("failed", "done", "cancelled")).status).toBe("cancelled");
    expect(sessionStatus(statuses("done", "cancelled")).status).toBe("cancelled");
    expect(sessionStatus(statuses("failed", "running")).status).toBe("running");
    expect(sessionStatus(statuses("cancelled")).status).toBe("cancelled");
  });
});

describe("click sync compares fingerprints, never age", () => {
  test("equal fingerprint = already latest + force option, no wake (server)", () => {
    expect(actions).toContain("当前已是最新（指纹一致）");
    expect(actions).toContain("upToDate: true");
    // Fingerprint equality itself is behavior-tested server-side
    // (fingerprintUpToDate in server-behavior.test.ts).
    expect(actions).toContain("force: z.boolean().default(false)");
  });
  test("client sync button fingerprint-checks; force-confirm forces", () => {
    expect(refreshMemoryArgs("sync-button")).toEqual({ mode: "manual", force: false });
    expect(refreshMemoryArgs("force-confirm")).toEqual({ mode: "manual", force: true });
  });
  test("different fingerprint imports collected; missing/failed wakes (server)", () => {
    expect(actions).toContain("imported.ok && !imported.unchanged");
    expect(actions).toContain("脚本快照缺失/导入失败，当场重采真实数据再导入");
    expect(actions).toContain("强制重新同步快照：绕过指纹判定，当场真重采真实数据再导入");
  });
  test("no 5-minute age rule anywhere in sync path (server)", () => {
    expect(actions).not.toContain("capturedAt 在 5 分钟内");
    expect(actions).not.toContain("超过 5 分钟");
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
