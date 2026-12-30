// Readonly script/tool write guards — root-cause fix for deployed
// hooks/tools being overwritten by stale snapshot content.
//
// Every write stage must refuse readonly targets (hooks/scripts/*.sh
// incl. "-2" copies, workspace/memory-tools/*.py, ts-spaces copies,
// guard, evidence logs): enqueueWriteOp central guard, flush
// pre-dispatch cancellation, getWriteQueueBatch hand-out,
// saveWriteQueueResult ok=true rejection, and the snapshot-import
// overlay. pathPolicy.ts is pure and imported for real;
// actions.ts cannot be imported here (space SDK tarball), so its
// wiring is pinned by source assertions.
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readSourceConcat } from "./sourceText";
import {
  isReadonlyScriptPath,
  readonlyWriteError,
  readonlyWriteTargets,
} from "../server/src/pathPolicy";
import {
  WRITE_OP_FLUSH_TIMEOUT_ERROR,
  flushingFailureCaseSql,
} from "../server/src/serverLogic";

const ACTIONS = readSourceConcat("server/src/actions.ts", "server/src/actions", "server/src/domain");
const SCHEMA = readFileSync(
  join(import.meta.dir, "../server/src/schema.ts"),
  "utf8",
);
const SERVER_LOGIC = readSourceConcat(
  "server/src/serverLogic.ts",
  "server/src/serverLogic",
);
const SKILL = readFileSync(
  join(import.meta.dir, "../../skills/memory-management/SKILL.md"),
  "utf8",
);
const GUIDE_ZH = readFileSync(
  join(import.meta.dir, "../../GUIDE.zh-CN.md"),
  "utf8",
);
const GUIDE_EN = readFileSync(
  join(import.meta.dir, "../../GUIDE.en.md"),
  "utf8",
);
const README = readFileSync(join(import.meta.dir, "../../README.md"), "utf8");

const HOOKS = [
  "side-chat-memory-daily-cleanup",
  "memory-architecture-audit",
  "memory-pending-push-watch",
  "memory-snapshot-daily",
  "memory-repo-update-check",
];
const TOOLS = [
  "memory_audit.py",
  "apply_write_queue.py",
  "collect_memory_snapshot.py",
  "backup_retention.py",
  "find_duplicates.py",
  "check_update.py",
  "evidence_log.py",
];
const READONLY_PATHS = [
  ...HOOKS.map((h) => `~/hooks/scripts/${h}.sh`),
  ...HOOKS.map((h) => `~/hooks/scripts/${h}-2.sh`),
  ...TOOLS.map((t) => `~/workspace/memory-tools/${t}`),
  "~/hooks/scripts/other-hook.sh",
  "~/workspace/memory-tools/bootstrap.py",
  "~/workspace/ts-spaces/memory-manager/tools/apply_write_queue.py",
  "~/workspace/side-chat-memory-guard/README.md",
  "~/workspace/side-chat-memory-guard/authorized-hashes.txt",
  "~/workspace/side-chat-memory-guard/extra.md",
  "~/memory/evidence-abcdef12.md",
];

describe("readonlyWriteTargets (enqueue/flush/receipt shared predicate)", () => {
  test("save/delete/delete-lines naming any readonly target are caught", () => {
    for (const path of READONLY_PATHS) {
      expect(isReadonlyScriptPath(path)).toBe(true);
      expect(readonlyWriteTargets("save-file", { path })).toEqual([path]);
      expect(readonlyWriteTargets("delete-file", { path })).toEqual([path]);
      expect(
        readonlyWriteTargets("delete-lines", {
          stages: [{ path, items: [{ path }] }],
          items: [{ path }],
        }),
      ).toEqual([path]);
      // Legacy flat items shape.
      expect(
        readonlyWriteTargets("delete-lines", { items: [{ path }] }),
      ).toEqual([path]);
    }
  });

  test("mixed delete-lines payload reports only the readonly targets", () => {
    expect(
      readonlyWriteTargets("delete-lines", {
        stages: [
          { path: "~/memory/topics/a.md", items: [] },
          { path: "~/hooks/scripts/memory-snapshot-daily.sh", items: [] },
        ],
      }),
    ).toEqual(["~/hooks/scripts/memory-snapshot-daily.sh"]);
  });

  test("dedupeKey fallback catches a missing/malformed payload", () => {
    expect(
      readonlyWriteTargets(
        "save-file",
        null,
        "save-file:~/hooks/scripts/side-chat-memory-daily-cleanup.sh",
      ),
    ).toEqual(["~/hooks/scripts/side-chat-memory-daily-cleanup.sh"]);
    expect(
      readonlyWriteTargets(
        "delete-file",
        {},
        "delete-file:~/workspace/memory-tools/memory_audit.py",
      ),
    ).toEqual(["~/workspace/memory-tools/memory_audit.py"]);
  });

  test("ordinary memory files and other kinds pass", () => {
    expect(
      readonlyWriteTargets("save-file", { path: "~/memory/topics/a.md" }),
    ).toEqual([]);
    expect(readonlyWriteTargets("save-file", { path: "~/TOOLS.md" })).toEqual(
      [],
    );
    expect(
      readonlyWriteTargets("hook-toggle", {
        hookId: "memory-snapshot-daily",
      }),
    ).toEqual([]);
    expect(readonlyWriteTargets("delete-backups", { names: ["x.bak"] })).toEqual(
      [],
    );
  });

  test("refusal message fixes the deploy direction", () => {
    const msg = readonlyWriteError(["~/hooks/scripts/memory-snapshot-daily.sh"]);
    expect(msg).toContain("只读，不可通过写队列落盘");
    expect(msg).toContain("不会重试");
    expect(msg).toContain("repo→deployed");
    expect(msg).toContain("禁止从空间快照、ts-spaces 空间副本或备份回写");
  });
});

describe("actions.ts wiring (source pins)", () => {
  test("1. enqueueWriteOp central guard throws before any DB work", () => {
    const start = ACTIONS.indexOf("async function enqueueWriteOp(");
    const block = ACTIONS.slice(start, start + 1200);
    expect(block).toContain("readonlyWriteTargets(");
    expect(block).toContain("throw new Error(readonlyWriteError(readonlyTargets))");
    // Guard throws before ANY DB work in the wrapper — including
    // dedupe-index creation — and before enqueueWriteOpOnce runs.
    expect(block.indexOf("throw new Error")).toBeLessThan(
      block.indexOf("ensureWriteQueueDedupeIndex(ctx)"),
    );
    expect(block.indexOf("throw new Error")).toBeLessThan(
      block.indexOf("enqueueWriteOpOnce(ctx, op"),
    );
  });

  test("2. flush cancels queued readonly ops pre-dispatch, terminally", () => {
    const start = ACTIONS.indexOf("async function flushWriteQueue(");
    const block = ACTIONS.slice(start, start + 2400);
    expect(block).toContain("cancelReadonlyWriteOps(ctx, beforeCancel)");
    // Targets are chosen from a re-select AFTER the cancels, so a
    // row replaced mid-cancel is judged by its new payload.
    // Active rows only (no all-statuses 500 window hiding pending).
    expect(block).toContain("const rows = await loadActiveRows();");
    expect(block.indexOf("cancelReadonlyWriteOps")).toBeLessThan(
      block.indexOf("const flushing ="),
    );
    // Cancelled is a real terminal status, excluded from counts.
    expect(SCHEMA).toContain('"cancelled"');
    expect(ACTIONS).toContain('status: "cancelled"');
    expect(SERVER_LOGIC).toContain("已取消（只读不可落盘）");
    // getWriteQueueBatch never hands readonly ops to the agent.
    expect(ACTIONS).toContain("cancelReadonlyWriteOps(ctx, flushingRows)");
    expect(ACTIONS).toContain("本批操作全部指向只读脚本/工具文件，已取消");
    // Stock readonly ops are purged on space open and on sync,
    // not only at flush time.
    expect(ACTIONS).toContain("async function purgeReadonlyWriteOps(");
    const overview = ACTIONS.slice(
      ACTIONS.indexOf("async function loadOverview("),
      ACTIONS.indexOf("async function loadOverview(") + 1200,
    );
    expect(overview).toContain("await purgeReadonlyWriteOps(ctx);");
    expect(overview.indexOf("purgeReadonlyWriteOps")).toBeLessThan(
      overview.indexOf("maybeFlushStrandedWriteQueue"),
    );
    const refresh = ACTIONS.slice(ACTIONS.indexOf("refreshMemory: defineAction("));
    expect(refresh).toContain("await purgeReadonlyWriteOps(ctx);");
    expect(refresh.indexOf("purgeReadonlyWriteOps")).toBeLessThan(
      refresh.indexOf("maybeFlushStrandedWriteQueue"),
    );
    // Dispatch prompt shell red line: no chmod/cp/mv/redirect over
    // deployed scripts; drift is the self-heal hook's job.
    expect(ACTIONS).toContain("【shell 红线】禁止用 shell 对部署脚本做任何写操作");
    expect(ACTIONS).toContain("pending-push 钩子每分钟纯脚本自愈");
  });

  test("2. dispatch prompt: readonly never fallback, permission L0-only", () => {
    expect(ACTIONS).toContain("第二步半（受保护文件兜底，仅限 L0 白名单文件");
    expect(ACTIONS).toContain("永不用文件工具兜底、永不从空间快照内容回写磁盘");
    expect(ACTIONS).toContain("永不从快照/ts-spaces 空间副本/备份恢复脚本");
    expect(ACTIONS).toContain("permission 兜底仅限 L0 白名单文件");
    expect(ACTIONS).toContain("~/workspace/system/system_prompt.md");
    expect(ACTIONS).toContain("白名单外的 permission 失败一律不兜底");
    expect(ACTIONS).toContain("审计 drift 修复方向固定 repo→deployed");
  });

  test("3. saveWriteQueueResult rejects readonly ok=true, cancels op", () => {
    expect(ACTIONS).toContain("ok=true 回执已拒绝");
    expect(ACTIONS).toContain("readonlyError: problem");
    expect(ACTIONS).toContain("已取消且不会重试");
    // Behaviour, not just pins: the shared transition the receipt
    // path runs (production CASE fragments) terminally cancels a
    // readonly flushing op — with the exact refusal error the
    // receipt path records — even when a newer payload is queued
    // behind it, and never leaves it failed-retained for retry.
    const problem = `${readonlyWriteError([
      "~/hooks/scripts/memory-snapshot-daily.sh",
    ])}；ok=true 回执已拒绝`;
    const caseSql = flushingFailureCaseSql({
      readonly: true,
      readonlyError: `${problem}，未置已落盘，已取消且不会重试。`,
      error: WRITE_OP_FLUSH_TIMEOUT_ERROR,
    });
    const db = new Database(":memory:");
    db.run(
      "CREATE TABLE write_queue (id INTEGER PRIMARY KEY, dedupe_key TEXT, status TEXT, error TEXT)",
    );
    db.run(
      "CREATE UNIQUE INDEX write_queue_active_dedupe_key ON write_queue (dedupe_key) WHERE status IN ('pending', 'failed')",
    );
    db.run(
      "INSERT INTO write_queue VALUES (1, 'save-file:~/hooks/scripts/memory-snapshot-daily.sh', 'flushing', '')",
    );
    db.run(
      "INSERT INTO write_queue VALUES (2, 'save-file:~/hooks/scripts/memory-snapshot-daily.sh', 'pending', '')",
    );
    const landed = db
      .query(
        `UPDATE write_queue SET status = ${caseSql.statusSql}, error = ${caseSql.errorSql}
         WHERE id = 1 AND status = 'flushing'
         RETURNING id, status, error`,
      )
      .all() as Array<{ id: number; status: string; error: string }>;
    expect(landed).toEqual([
      {
        id: 1,
        status: "cancelled",
        error: `${problem}，未置已落盘，已取消且不会重试。`,
      },
    ]);
    db.close();
  });

  test("4. snapshot overlay skips readonly save/delete/delete-lines", () => {
    const start = ACTIONS.indexOf(
      "async function applyPendingWriteOpsToSnapshot(",
    );
    const block = ACTIONS.slice(start, start + 6000);
    // save (pre-existing) + delete-file + delete-lines stage;
    // done/cancelled excluded by the active-only query itself.
    // Active ops + done-after-capture (old collect cannot
    // resurrect), ordered/filtered by sortOverlayOps.
    expect(block).toContain("sortOverlayOps(");
    expect(block).toContain("status} = 'done'");
    expect(
      block.split("if (isReadonlyScriptPath(").length - 1,
    ).toBeGreaterThanOrEqual(3);
    expect(block).toContain("if (isReadonlyScriptPath(stage.path)) continue;");
    // Legacy readonly stages are dropped when merging delete-lines.
    expect(ACTIONS).toContain("!isReadonlyScriptPath(s.path)");
  });

  test("5. wake/sync/audit/update prompts carry the deploy rule", () => {
    expect(ACTIONS).toContain("const READONLY_DEPLOY_RULE =");
    expect(ACTIONS).toContain("禁止从空间快照内容、ts-spaces 空间副本或备份恢复/回写脚本");
    // snapshotPushInstruction (sync + every wake kind) appends it.
    const snap = ACTIONS.slice(
      ACTIONS.indexOf("function snapshotPushInstruction("),
      ACTIONS.indexOf("function snapshotPushInstruction(") + 2000,
    );
    expect(snap).toContain("READONLY_DEPLOY_RULE");
    // Audit instruction + main-chat update prompt fix the direction.
    expect(ACTIONS).toContain("部署脚本 drift 告警");
    expect(ACTIONS).toContain("禁止从空间快照、ts-spaces 空间副本或备份恢复脚本；审计 drift 修复方向固定 repo→deployed");
  });
});

describe("docs carry the same rule (skill/GUIDE/README)", () => {
  test("skill: repo→deployed, never snapshot/ts-spaces/backup restore", () => {
    expect(SKILL).toContain("Deployed-script direction is fixed repo→deployed");
    expect(SKILL).toContain("Never restore or write back a script from space snapshot content");
    expect(SKILL).toContain("permission fallback is L0-whitelist only");
  });

  test("GUIDE zh/en + README: sealed paths and fixed direction", () => {
    expect(GUIDE_ZH).toContain("全路径封堵");
    expect(GUIDE_ZH).toContain("部署方向固定 repo→deployed");
    expect(GUIDE_ZH).toContain("permission 兜底仅 L0 白名单文件");
    expect(GUIDE_EN).toContain("Readonly scripts are sealed on every write path");
    expect(GUIDE_EN).toContain("Deploy direction is fixed repo→deployed");
    expect(README).toContain("repo→deployed");
    expect(README).toContain("permission 兜底仅 L0 白名单");
  });
});
