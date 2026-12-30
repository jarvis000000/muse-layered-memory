import { describe, expect, test } from "bun:test";
import { readSourceConcat } from "./sourceText";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "..");
const app = readSourceConcat("client/src/App.tsx", "client/src/types.ts", "client/src/lib", "client/src/components", "client/src/panels");
const priv = readSourceConcat("server/src/privileged.ts", "server/src/privileged");

describe("任务记录查看详情", () => {
  test("每条会话有查看详情按钮并打开详情弹窗", () => {
    expect(app).toContain("查看详情");
    expect(app).toContain("setDetailSessionId(session.sessionId)");
    expect(app).toContain("aria-label={`任务详情 ${detailSession.kindLabel}`}");
  });
  test("详情逐轮显示输入、输出摘要、时间、状态", () => {
    expect(app).toContain("第 {i + 1} 轮");
    expect(app).toContain("发送 {turn.createdAt}");
    expect(app).toContain("完成 {turn.finishedAt}");
    expect(app).toContain("whitespace-pre-wrap break-words text-sm\">{turn.input}");
    // Detail shows the FULL summary; plainSummary (160-char cap) is
    // only for list cards.
    expect(app).toContain("turn.summary ? turn.summary :");
    expect(app).not.toContain("plainSummary(turn.summary)");
  });
});

describe("零AI快照导入真实路径", () => {
  test("allowedRelDir 与目录自身 realpath 比较（bind mount/符号链接中间目录）", () => {
    expect(priv).toContain("const allowedReal = await realpath(join(home, allowedRelDir))");
    expect(priv).toContain("relative(allowedReal, targetReal)");
  });
  test("优先选真正含快照文件的 home 候选，缺失与逃逸分开报错", () => {
    expect(priv).toContain('access(join(candidate, "workspace/memory-tools/memory-snapshot.json"))');
    expect(priv).toContain("快照文件不存在");
    expect(priv).toContain("不是普通文件（或为符号链接）");
  });
});
