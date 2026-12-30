// UI copy alignment (simplified update / inventory / backup
// retention) + callback-token purpose binding. actions/client/
// privileged need the space runtime to execute, so these are source
// pins in the same style as update-contract.test.ts.
import { describe, expect, test } from "bun:test";
import { readSourceConcat } from "./sourceText";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "..");
const read = (rel: string) => readFileSync(join(root, rel), "utf8");
const actions = readSourceConcat("server/src/actions.ts", "server/src/actions", "server/src/domain");
const client = readSourceConcat("client/src/App.tsx", "client/src/types.ts", "client/src/lib", "client/src/components", "client/src/panels");
const privileged = readSourceConcat("server/src/privileged.ts", "server/src/privileged");

describe("关于/更新文案: 只查不同 + 复制提示词去主聊天粘贴", () => {
  test("about card tip no longer describes a two-step pull", () => {
    expect(client).not.toContain("拉取两步确认");
    expect(client).not.toContain("维护者模式先报告变更清单");
    expect(client).toContain(
      "更新只查本地与远端是否不同（不同即有更新）；有更新时点「复制更新提示词」去主聊天粘贴发送",
    );
    expect(client).not.toContain("经待推送队列转交主聊天");
  });

  test("update-check copy matches the copy-prompt model", () => {
    for (const src of [client, actions]) {
      expect(src).not.toContain("唤醒 Muse 询问");
      expect(src).not.toContain("确认后再拉取");
      expect(src).toContain("只比对本地与远端是否不同");
      expect(src).toContain("复制更新提示词");
      expect(src).toMatch(/主聊天粘贴|粘贴到主聊天/);
      expect(src).not.toContain("点「复制更新提示词」粘贴到主聊天");
    }
    // privileged.ts hook copy is owned by the hook/privileged change
    // set; only the simplified-model phrase is pinned here.
    expect(privileged).toContain("只比对本地与远端是否不同");
  });
});

describe("盘点文案与现行口径一致", () => {
  test("no 'only secrets excluded / everything editable' claim", () => {
    expect(client).not.toContain("唯一不纳入");
    expect(client).not.toContain("全部收录文件可编辑");
    expect(client).toContain("密钥凭据永不纳入，其余未收录项");
    expect(client).toContain("记忆文本可编辑、执行类脚本只读");
  });

  test("inventory scope is editable in-panel, effective next collect", () => {
    expect(client).toContain("添加自定义条目/删除默认条目，下次采集生效");
    expect(client).toContain("可在下方「盘点范围管理」添加自定义条目");
  });
});

describe("备份保留: opt-in 默认关/手动, 不是自动清理", () => {
  test("no copy claims backups are auto-cleaned by default", () => {
    for (const src of [client, actions]) {
      expect(src).not.toContain("自动保留清理");
      expect(src).not.toContain("由每日纯脚本钩子自动清理");
      expect(src).not.toContain("另有自动保留策略");
    }
  });

  test("client and server state opt-in/default-off/manual wording", () => {
    expect(client).toContain("备份保留清理是 opt-in、默认关闭");
    expect(client).toContain("不启用时只靠手动删除/清空");
    expect(actions).toContain("备份保留清理是 opt-in、默认关闭只报告不删");
    expect(actions).toContain("retention-config.json 显式启用后");
    expect(privileged).toContain("opt-in、默认关闭只报告将删除数、不真删");
  });
});

describe("token 用途绑定 (kind/run)", () => {
  test("saveSnapshot only accepts snapshot-push kinds", () => {
    const start = actions.indexOf("const SNAPSHOT_PUSH_KINDS");
    expect(start).toBeGreaterThan(-1);
    const setLiteral = actions.slice(start, actions.indexOf("]);", start));
    for (const kind of [
      "organize",
      "modify",
      "search",
      "audit",
      "cleanup",
      "refresh",
    ]) {
      expect(setLiteral).toContain(`"${kind}"`);
    }
    // Tokens minted for other purposes must not push a snapshot.
    expect(setLiteral).not.toContain('"writeback"');
    expect(setLiteral).not.toContain('"update-check"');
    expect(actions).toContain("SNAPSHOT_PUSH_KINDS.has(run.kind)");
  });

  test("saveSnapshot binds token to the same run/session when supplied", () => {
    expect(actions).toContain("args.runId === undefined || args.runId === run.id");
    expect(actions).toContain(
      "args.sessionId === (run.sessionId || `legacy-${run.id}`)",
    );
    // Both dispatch sites (wake kinds + refresh fallback) pass the
    // run/session binding into the snapshot instruction.
    expect(actions).toContain("snapshotPushInstruction(token, run.id, sessionId, force)");
    expect(actions).toContain("snapshotPushInstruction(token, runId, sessionId)");
  });

  test("other callback tokens stay bound to their run/batch/path", () => {
    // saveTaskResult: runId + sessionId + token, running only.
    expect(actions).toContain("run.token !== args.token");
    expect(actions).toContain("(run.sessionId || `legacy-${run.id}`) !== args.sessionId");
    // saveUpdateCheckResult additionally pins the kind.
    expect(actions).toContain('run.kind !== "update-check"');
    // Write-queue fetch/receipt: batchId rows + flushing + token.
    expect(actions).toContain("eq(schema.writeQueue.batchId, args.batchId)");
    expect(actions).toContain('r.status === "flushing" && r.token && r.token === args.token');
    // saveImagePreview: canonical path row + token.
    expect(actions).toContain("!row.token || row.token !== args.token");
  });

  test("tokenless owner-only actions document the platform-auth assumption", () => {
    expect(actions).toContain("Platform-auth assumption");
    expect(actions).toContain("listPendingPushes");
    expect(actions).toContain("cannot be bound");
  });
});
