// Praise-memory toggle contract tests.
//
// The owner setting mirrors evidence-card: app_state is the
// space-side source of truth, every change syncs to the real home
// file ~/workspace/memory-tools/praise-memory.json through the
// write queue (kind praise-memory-setting), and the receipt note
// must prove praise-memory.json + enabled=true|false matching the
// payload. The one deliberate difference: praise-memory defaults
// OFF (absent app_state / absent file = do not record compliments),
// evidence-card defaults ON. The pure verdicts live in
// serverLogic.ts and the get/set handler core in
// praiseMemorySetting.ts (injected effects), both exercised
// directly below; actions.ts/App.tsx cannot be imported here
// (space SDK tarball), so only their remaining wiring (schema
// enum, delegation, receipt/dispatch text, About card) is pinned
// by source assertions.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  boolSettingReceiptNoteOk,
  parseBoolSettingEnabled,
} from "../server/src/serverLogic";
import {
  buildPraiseMemorySettingOp,
  praisePendingStatus,
  runGetPraiseMemorySetting,
  runSetPraiseMemorySetting,
} from "../server/src/praiseMemorySetting";

const ACTIONS = readFileSync(
  join(import.meta.dir, "../server/src/actions.ts"),
  "utf8",
);
const SCHEMA = readFileSync(
  join(import.meta.dir, "../server/src/schema.ts"),
  "utf8",
);
const APP = readFileSync(join(import.meta.dir, "../client/src/App.tsx"), "utf8");

describe("parseBoolSettingEnabled (behaviour)", () => {
  test("absent value falls back to each setting's own default", () => {
    // Praise-memory: default OFF. Evidence-card: default ON.
    expect(parseBoolSettingEnabled("", false)).toBe(false);
    expect(parseBoolSettingEnabled("", true)).toBe(true);
  });
  test("stored 1/true is on, 0 and anything else is off", () => {
    expect(parseBoolSettingEnabled("1", false)).toBe(true);
    expect(parseBoolSettingEnabled("true", false)).toBe(true);
    expect(parseBoolSettingEnabled("0", true)).toBe(false);
    expect(parseBoolSettingEnabled("false", true)).toBe(false);
    expect(parseBoolSettingEnabled("garbage", true)).toBe(false);
  });
});

describe("boolSettingReceiptNoteOk (behaviour)", () => {
  const payload = (enabled: unknown) =>
    JSON.stringify({ version: 1, enabled, settingId: "s1", setAt: "t" });
  test("accepts a note naming praise-memory.json + matching enabled", () => {
    expect(
      boolSettingReceiptNoteOk(
        payload(true),
        "夸奖记忆开关已写 ~/workspace/memory-tools/praise-memory.json enabled=true",
        "praise-memory.json",
      ),
    ).toBe(true);
    expect(
      boolSettingReceiptNoteOk(
        payload(false),
        "夸奖记忆开关已写 ~/workspace/memory-tools/praise-memory.json enabled=false",
        "praise-memory.json",
      ),
    ).toBe(true);
  });
  test("rejects mismatched state, wrong file, bare ok and dry-run", () => {
    expect(
      boolSettingReceiptNoteOk(
        payload(true),
        "praise-memory.json enabled=false",
        "praise-memory.json",
      ),
    ).toBe(false);
    expect(
      boolSettingReceiptNoteOk(
        payload(true),
        "evidence-card.json enabled=true",
        "praise-memory.json",
      ),
    ).toBe(false);
    expect(boolSettingReceiptNoteOk(payload(true), "ok", "praise-memory.json")).toBe(false);
    expect(boolSettingReceiptNoteOk(payload(true), "", "praise-memory.json")).toBe(false);
    expect(
      boolSettingReceiptNoteOk(
        payload(true),
        "dry-run：将写 ~/workspace/memory-tools/praise-memory.json enabled=true（no-op，未写入）",
        "praise-memory.json",
      ),
    ).toBe(false);
  });
  test("rejects corrupt payloads and non-boolean enabled", () => {
    expect(
      boolSettingReceiptNoteOk("{corrupt", "praise-memory.json enabled=true", "praise-memory.json"),
    ).toBe(false);
    expect(
      boolSettingReceiptNoteOk(payload(1), "praise-memory.json enabled=true", "praise-memory.json"),
    ).toBe(false);
    expect(
      boolSettingReceiptNoteOk(payload("true"), "praise-memory.json enabled=true", "praise-memory.json"),
    ).toBe(false);
  });
});

describe("praise-memory wiring (source pinned)", () => {
  test("schema enum and write-op kind carry praise-memory-setting", () => {
    expect(SCHEMA).toContain('"praise-memory-setting"');
    expect(ACTIONS).toContain('| "praise-memory-setting"');
    expect(ACTIONS).toContain('"praise-memory-setting": "夸奖记忆开关同步"');
    expect(ACTIONS).toContain(
      'case "praise-memory-setting":\n      return "~/workspace/memory-tools/praise-memory.json";',
    );
  });
  test("actions delegate to the behaviour-tested handler core", () => {
    // Only the wiring that behaviour tests cannot reach (SDK
    // import) stays pinned: state key + default-OFF load, fresh
    // settingId/setAt minting, and get/set delegation. The
    // handler behaviour itself is tested below, not by pinning
    // its source text.
    expect(ACTIONS).toContain('const PRAISE_MEMORY_STATE_KEY = "praise_memory_enabled";');
    const load = ACTIONS.slice(
      ACTIONS.indexOf("async function loadPraiseMemoryEnabled"),
      ACTIONS.indexOf("async function enqueuePraiseMemorySetting"),
    );
    expect(load).toContain("parseBoolSettingEnabled(raw, false)");
    const enqueue = ACTIONS.slice(
      ACTIONS.indexOf("async function enqueuePraiseMemorySetting"),
      ACTIONS.indexOf("/* ---------------- 盘点范围管理"),
    );
    expect(enqueue).toContain("buildPraiseMemorySettingOp(");
    expect(enqueue).toContain("crypto.randomUUID()");
    expect(enqueue).toContain("new Date().toISOString()");
    expect(ACTIONS).toContain("runGetPraiseMemorySetting({");
    expect(ACTIONS).toContain("runSetPraiseMemorySetting(");
    expect(ACTIONS).toContain(
      'appStateSet(ctx, PRAISE_MEMORY_STATE_KEY, enabled ? "1" : "0")',
    );
  });
  test("receipt contract and dispatch prompt name the praise op", () => {
    expect(ACTIONS).toContain(
      "praise-memory-setting 回执 note 须含 praise-memory.json 与 enabled=true/false 且与载荷一致",
    );
    expect(ACTIONS).toContain('if (kind === "praise-memory-setting")');
    expect(ACTIONS).toContain(
      "夸奖记忆开关回执不符合契约（note 须含 praise-memory.json 与 enabled=true/false 且与载荷一致，dry-run 不算落盘）",
    );
    // Dispatch prompt (writeFlushMessage) tells the woken agent the
    // script lands this op atomically; no manual file-tool rewrite.
    const flush = ACTIONS.slice(
      ACTIONS.indexOf("function writeFlushMessage("),
      ACTIONS.indexOf("async function flushWriteQueue("),
    );
    expect(flush).toContain("praise-memory-setting（夸奖记忆开关）由脚本原子写");
    expect(flush).toContain("~/workspace/memory-tools/praise-memory.json");
    expect(flush).toContain("不要用文件工具手动改写该文件");
  });
  test("About card switch defaults off and explains the behaviour", () => {
    expect(APP).toContain('queryKey: ["praise-memory-setting"]');
    expect(APP).toContain("api.getPraiseMemorySetting({})");
    expect(APP).toContain("api.setPraiseMemorySetting({ enabled })");
    expect(APP).toContain("praiseQuery.data?.desiredEnabled");
    expect(APP).toContain('aria-label="夸奖记忆开关"');
    expect(APP).toContain("夸奖记忆");
    expect(APP).toContain("明确夸奖时记录被夸内容");
    expect(APP).toContain("默认关闭");
    expect(APP).toContain("~/workspace/memory-tools/praise-memory.json");
    // Reconciliation display: desired state + pending marker,
    // never a bare 当前：开/关 that implies it already governs.
    expect(APP).toContain("（待落盘，落盘后生效）");
    expect(APP).toContain("（已生效）");
    expect(APP).not.toContain("当前：开（记录被夸内容）");
    expect(APP).not.toContain("当前：关（不记录）");
    expect(ACTIONS).toContain("loadPraisePendingStatus(ctx)");
    expect(ACTIONS).toContain("desiredEnabled: z.boolean()");
    expect(ACTIONS).toContain("pendingFlush: z.boolean()");
  });
});

describe("buildPraiseMemorySettingOp (behaviour)", () => {
  test("op carries kind/dedupe/payload and names the file + state", () => {
    expect(buildPraiseMemorySettingOp(true, "id-1", "2026-12-28T00:00:00Z")).toEqual({
      kind: "praise-memory-setting",
      dedupeKey: "praise-memory-setting",
      payload: {
        version: 1,
        enabled: true,
        settingId: "id-1",
        setAt: "2026-12-28T00:00:00Z",
      },
      summary:
        "同步夸奖记忆开关到 ~/workspace/memory-tools/praise-memory.json（开：明确夸奖时记录被夸内容）",
    });
    const off = buildPraiseMemorySettingOp(false, "id-2", "t2");
    expect(off.payload.enabled).toBe(false);
    expect(off.summary).toContain("praise-memory.json");
    expect(off.summary).toContain("关：不记录夸奖");
    // Injected identity passes through verbatim, so successive
    // toggles (OFF->ON->OFF) never produce identical payloads.
    expect(off.payload.settingId).not.toBe(
      buildPraiseMemorySettingOp(false, "id-3", "t2").payload.settingId,
    );
  });
});

describe("runGetPraiseMemorySetting (behaviour)", () => {
  const empty = { pending: 0 };
  test("non-owner reads nothing and gets default-off refusal", async () => {
    const boom = async () => {
      throw new Error("must not be called");
    };
    await expect(
      runGetPraiseMemorySetting({
        owner: false,
        emptyWriteQueue: empty,
        loadEnabled: boom,
        loadPendingStatus: boom,
        loadWriteQueue: boom,
      }),
    ).resolves.toEqual({
      ok: false,
      enabled: false,
      desiredEnabled: false,
      pendingFlush: false,
      pendingStatus: "",
      writeQueue: empty,
      error: "只有用户能查看夸奖记忆开关。",
    });
  });
  test("owner gets stored state (absent = OFF) and queue summary", async () => {
    const queue = { pending: 2 };
    await expect(
      runGetPraiseMemorySetting({
        owner: true,
        emptyWriteQueue: empty,
        // Absent app_state, parsed with the praise default.
        loadEnabled: async () => parseBoolSettingEnabled("", false),
        loadPendingStatus: async () => "" as const,
        loadWriteQueue: async () => queue,
      }),
    ).resolves.toEqual({
      ok: true,
      enabled: false,
      desiredEnabled: false,
      pendingFlush: false,
      pendingStatus: "",
      writeQueue: queue,
      error: "",
    });
    await expect(
      runGetPraiseMemorySetting({
        owner: true,
        emptyWriteQueue: empty,
        loadEnabled: async () => parseBoolSettingEnabled("1", false),
        loadPendingStatus: async () => "pending" as const,
        loadWriteQueue: async () => queue,
      }),
    ).resolves.toMatchObject({
      ok: true,
      enabled: true,
      desiredEnabled: true,
      pendingFlush: true,
      pendingStatus: "pending",
    });
  });
});

describe("runSetPraiseMemorySetting (behaviour)", () => {
  const empty = { pending: 0 };
  function deps(events: string[], over: Record<string, unknown> = {}) {
    return {
      owner: true,
      emptyWriteQueue: empty,
      persist: async (enabled: boolean) => {
        events.push(`persist:${enabled}`);
      },
      enqueue: async (enabled: boolean) => {
        events.push(`enqueue:${enabled}`);
      },
      markEnqueueFailed: async () => {
        events.push("mark-enqueue-failed");
      },
      clearEnqueueFailed: async () => {
        events.push("clear-enqueue-failed");
      },
      maybeAutoFlush: async () => {
        events.push("flush");
      },
      loadPendingStatus: async () => "pending" as const,
      loadWriteQueue: async () => {
        events.push("queue");
        return { pending: 1 };
      },
      ...over,
    };
  }
  test("non-owner: no persist/enqueue/flush, refusal result", async () => {
    const events: string[] = [];
    await expect(
      runSetPraiseMemorySetting(deps(events, { owner: false }), true),
    ).resolves.toEqual({
      ok: false,
      enabled: false,
      desiredEnabled: false,
      pendingFlush: false,
      pendingStatus: "",
      writeQueue: empty,
      error: "只有用户能修改夸奖记忆开关。",
    });
    expect(events).toEqual([]);
  });
  test("owner: persist -> enqueue -> flush, in that order", async () => {
    for (const enabled of [true, false]) {
      const events: string[] = [];
      await expect(
        runSetPraiseMemorySetting(deps(events), enabled),
      ).resolves.toEqual({
        ok: true,
        enabled,
        desiredEnabled: enabled,
        pendingFlush: true,
        pendingStatus: "pending",
        writeQueue: { pending: 1 },
        error: "",
      });
      expect(events).toEqual([
        `persist:${enabled}`,
        `enqueue:${enabled}`,
        "clear-enqueue-failed",
        "flush",
        "queue",
      ]);
    }
  });
  test("enqueue failure: persisted but reported not-landed, no flush", async () => {
    const events: string[] = [];
    const result = await runSetPraiseMemorySetting(
      deps(events, {
        enqueue: async (enabled: boolean) => {
          events.push(`enqueue:${enabled}`);
          throw new Error("queue down");
        },
      }),
      true,
    );
    expect(result.ok).toBe(false);
    expect(result.enabled).toBe(true);
    expect(result.desiredEnabled).toBe(true);
    expect(result.pendingFlush).toBe(true);
    expect(result.pendingStatus).toBe("enqueue-failed");
    expect(result.error).toContain("praise-memory.json");
    expect(result.error).toContain("入队失败");
    expect(result.error).toContain("queue down");
    // Marker persisted so polling get keeps reporting 待落盘
    // instead of flipping to 已生效 with no queue op to derive from.
    expect(events).toEqual([
      "persist:true",
      "enqueue:true",
      "mark-enqueue-failed",
      "queue",
    ]);
  });
  test("persist failure propagates and nothing is enqueued", async () => {
    const events: string[] = [];
    await expect(
      runSetPraiseMemorySetting(
        deps(events, {
          persist: async () => {
            throw new Error("db down");
          },
        }),
        true,
      ),
    ).rejects.toThrow("db down");
    expect(events).toEqual([]);
  });
});

describe("praisePendingStatus (behaviour)", () => {
  const rows = (...statuses: string[]) => statuses.map((status) => ({ status }));
  test("no rows / only terminal rows = landed, no pending marker", () => {
    expect(praisePendingStatus([])).toBe("");
    expect(praisePendingStatus(rows("done"))).toBe("");
    expect(praisePendingStatus(rows("cancelled", "done"))).toBe("");
  });
  test("latest active op decides (rows newest first)", () => {
    expect(praisePendingStatus(rows("pending", "done"))).toBe("pending");
    expect(praisePendingStatus(rows("pending", "flushing"))).toBe("pending");
    expect(praisePendingStatus(rows("flushing", "done"))).toBe("flushing");
    expect(praisePendingStatus(rows("failed", "done"))).toBe("failed");
    // A done row newer than an older active row does not hide it:
    // the active op still has to land (or fail) after that receipt.
    expect(praisePendingStatus(rows("done", "pending"))).toBe("pending");
  });
});
