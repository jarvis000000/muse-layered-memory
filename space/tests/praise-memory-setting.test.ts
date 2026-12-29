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
  WRITE_OP_KIND_LABELS,
  boolSettingReceiptNoteOk,
  parseBoolSettingEnabled,
  pickWriteQueueLastError,
  writeQueuePreviewTarget,
} from "../server/src/serverLogic";
import {
  newPraisePollState,
  praisePollInterval,
  praisePollObserve,
  praisePollReset,
} from "../client/src/praisePoll";
import {
  buildPraiseMemorySettingOp,
  isSupersededPraiseError,
  parsePraiseDesiredState,
  PRAISE_SUPERSEDED_ERROR,
  praiseReconciliation,
  runGetPraiseMemorySetting,
  runMigrateLegacyPraise,
  runSetPraiseMemorySetting,
  serializePraiseDesiredState,
  supersededPraiseRowIds,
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
    // Preview label/target are pure serverLogic, exercised for real.
    expect(WRITE_OP_KIND_LABELS["praise-memory-setting"]).toBe(
      "夸奖记忆开关同步",
    );
    expect(
      writeQueuePreviewTarget({
        kind: "praise-memory-setting",
        payloadJson: "{}",
      }),
    ).toBe("~/workspace/memory-tools/praise-memory.json");
  });
  test("actions delegate to the behaviour-tested handler core", () => {
    // Only the wiring that behaviour tests cannot reach (SDK
    // import) stays pinned: state key + default-OFF load, fresh
    // settingId/setAt minting, and get/set delegation. The
    // handler behaviour itself is tested below, not by pinning
    // its source text.
    expect(ACTIONS).toContain('const PRAISE_MEMORY_STATE_KEY = "praise_memory_enabled";');
    const load = ACTIONS.slice(
      ACTIONS.indexOf("async function loadPraiseDesiredState"),
      ACTIONS.indexOf("async function enqueuePraiseMemorySetting"),
    );
    expect(load).toContain("parsePraiseDesiredState(raw)");
    // Reconciliation rows come from loadSettingQueueRows (active
    // rows + latest done proof, payloads read for settingId
    // proof — the done proof can no longer be crowded out of a
    // newest-50 window); stale marker cleared on done proof.
    expect(load).toContain(
      'loadSettingQueueRows(ctx, "praise-memory-setting")',
    );
    expect(ACTIONS).toContain("payloadJson: schema.writeQueue.payloadJson");
    expect(load).toContain("praiseReconciliation(desired, rows, marker)");
    expect(load).toContain("PRAISE_MEMORY_ENQUEUE_FAILED_KEY, \"0\"");
    const enqueue = ACTIONS.slice(
      ACTIONS.indexOf("async function enqueuePraiseMemorySetting"),
      ACTIONS.indexOf("/* ---------------- 盘点范围管理"),
    );
    expect(enqueue).toContain("buildPraiseMemorySettingOp(");
    expect(enqueue).toContain("settingId,");
    expect(enqueue).toContain("new Date().toISOString()");
    expect(ACTIONS).toContain("mintSettingId: () => crypto.randomUUID()");
    expect(ACTIONS).toContain("serializePraiseDesiredState(enabled, settingId)");
    expect(ACTIONS).toContain("runGetPraiseMemorySetting({");
    expect(ACTIONS).toContain("runSetPraiseMemorySetting(");
    expect(ACTIONS).not.toContain(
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
    // pendingStatus drives distinct failure display + retry;
    // read failure is unknown, never 已生效; polling is capped
    // and only for pending/flushing.
    expect(APP).toContain("praiseQuery.data?.pendingStatus");
    expect(APP).toContain("（落盘失败，未生效）");
    expect(APP).toContain("（入队失败，未生效）");
    expect(APP).toContain("（未确认是否生效）");
    expect(APP).toContain("重试同步");
    expect(APP).toContain("读取失败，状态未知");
    expect(APP).toContain("重新读取");
    expect(APP).toContain("praisePollReset(praisePoll.current, Date.now())");
    expect(APP).toContain("刷新状态");
    expect(APP).not.toContain("q.state.data?.pendingFlush ? 6000");
    expect(APP).not.toContain("当前：开（记录被夸内容）");
    expect(APP).not.toContain("当前：关（不记录）");
    expect(ACTIONS).toContain("loadPraisePendingStatus(ctx, desired)");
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
        loadDesired: boom,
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
        // Absent app_state = default OFF, never toggled.
        loadDesired: async () => parsePraiseDesiredState(""),
        loadPendingStatus: async (desired) =>
          praiseReconciliation(desired, [], false),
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
        loadDesired: async () =>
          parsePraiseDesiredState(serializePraiseDesiredState(true, "s1")),
        loadPendingStatus: async (desired) =>
          praiseReconciliation(
            desired,
            [{ status: "pending", payloadJson: JSON.stringify({ enabled: true, settingId: "s1" }) }],
            false,
          ),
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
  test("legacy bare value auto-migrates on read", async () => {
    const migrated: string[] = [];
    const r = await runGetPraiseMemorySetting({
      owner: true,
      emptyWriteQueue: empty,
      loadDesired: async () => parsePraiseDesiredState("1"),
      migrateLegacy: async (legacy) => {
        migrated.push(String(legacy.enabled));
        return { enabled: legacy.enabled, settingId: "mig-1", present: true };
      },
      loadPendingStatus: async (desired) =>
        praiseReconciliation(desired,
          [{ status: "pending", payloadJson: JSON.stringify({ enabled: true, settingId: "mig-1" }) }], false),
      loadWriteQueue: async () => empty,
    });
    expect(migrated).toEqual(["true"]);
    expect(r).toMatchObject({ ok: true, enabled: true, pendingStatus: "pending" });
  });
});

describe("runSetPraiseMemorySetting (behaviour)", () => {
  const empty = { pending: 0 };
  function deps(events: string[], over: Record<string, unknown> = {}) {
    return {
      owner: true,
      emptyWriteQueue: empty,
      mintSettingId: () => "minted-1",
      persist: async (enabled: boolean, settingId: string) => {
        events.push(`persist:${enabled}:${settingId}`);
      },
      enqueue: async (enabled: boolean, settingId: string) => {
        events.push(`enqueue:${enabled}:${settingId}`);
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
      loadPendingStatus: async (desired) =>
        praiseReconciliation(
          desired,
          [{ status: "pending", payloadJson: JSON.stringify({ enabled: desired.enabled, settingId: desired.settingId }) }],
          false,
        ),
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
        `persist:${enabled}:minted-1`,
        `enqueue:${enabled}:minted-1`,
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
        enqueue: async (enabled: boolean, settingId: string) => {
          events.push(`enqueue:${enabled}:${settingId}`);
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
      "persist:true:minted-1",
      "enqueue:true:minted-1",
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

describe("praiseReconciliation (behaviour)", () => {
  const row = (status: string, enabled: boolean, settingId: string) => ({
    status,
    payloadJson: JSON.stringify({ version: 1, enabled, settingId }),
  });
  const desired = (enabled: boolean, settingId: string | null, present = true) =>
    ({ enabled, settingId, present });
  test("landed only on done proof with matching settingId+enabled", () => {
    expect(praiseReconciliation(desired(true, "s1"), [row("done", true, "s1")], false)).toBe("");
    // Stale enqueue-failed marker does not override done proof
    // (caller clears it); marker alone never sticks 已生效->pending.
    expect(praiseReconciliation(desired(true, "s1"), [row("done", true, "s1")], true)).toBe("");
    // Done for another settingId / opposite state proves nothing.
    expect(praiseReconciliation(desired(true, "s2"), [row("done", true, "s1")], false)).toBe("unconfirmed");
    expect(praiseReconciliation(desired(true, "s1"), [row("done", false, "s1")], false)).toBe("unconfirmed");
  });
  test("crash window / legacy / manual edit read unconfirmed, not landed", () => {
    // Persisted desired, enqueue never happened, no marker:
    // the old derivation reported 已生效 here.
    expect(praiseReconciliation(desired(true, "s1"), [], false)).toBe("unconfirmed");
    expect(praiseReconciliation(desired(true, "s1"), [], true)).toBe("enqueue-failed");
    // Legacy bare "1" desired state: no settingId to prove.
    expect(praiseReconciliation(parsePraiseDesiredState("1"), [row("done", true, "s1")], false)).toBe("unconfirmed");
    expect(praiseReconciliation(parsePraiseDesiredState("0"), [], false)).toBe("unconfirmed");
  });
  test("active op for desired settingId reports its state; other op unconfirmed", () => {
    for (const st of ["pending", "flushing", "failed"] as const) {
      expect(praiseReconciliation(desired(false, "s1"), [row(st, false, "s1")], false)).toBe(st);
    }
    expect(praiseReconciliation(desired(true, "s2"), [row("pending", true, "s1")], false)).toBe("unconfirmed");
    // Stale active row for OLD settingId must not mask new done proof.
    for (const st of ["pending", "flushing", "failed"]) {
      expect(praiseReconciliation(desired(true, "s2"),
        [row(st, false, "s1"), row("done", true, "s2")], false)).toBe("");
    }
    expect(praiseReconciliation(desired(true, "s1"), [{ status: "pending", payloadJson: "{corrupt" }], false)).toBe("unconfirmed");
  });
  test("never toggled default OFF is landed; done ON contradicts it", () => {
    expect(praiseReconciliation(parsePraiseDesiredState(""), [], false)).toBe("");
    expect(praiseReconciliation(parsePraiseDesiredState(""), [row("done", false, "s1")], false)).toBe("");
    expect(praiseReconciliation(parsePraiseDesiredState(""), [row("done", true, "s1")], false)).toBe("unconfirmed");
  });
  test("desired state round-trips; garbage is default OFF present", () => {
    expect(parsePraiseDesiredState(serializePraiseDesiredState(true, "abc"))).toEqual({
      enabled: true, settingId: "abc", present: true,
    });
    expect(parsePraiseDesiredState("garbage")).toEqual({
      enabled: false, settingId: null, present: true,
    });
    expect(parsePraiseDesiredState('{"enabled":"yes","settingId":"x"}').settingId).toBeNull();
  });
});

describe("supersededPraiseRowIds (behaviour)", () => {
  const row = (id: number, status: string, settingId: string | null) => ({
    id,
    status,
    payloadJson:
      settingId === null ? "not json" : JSON.stringify({ enabled: true, settingId }),
  });
  const desired = { enabled: false, settingId: "new", present: true };
  test("old pending/failed rows superseded; desired/flushing/done kept", () => {
    expect(
      supersededPraiseRowIds(desired, [
        row(1, "failed", "old"),
        row(2, "pending", "old"),
        row(3, "pending", "new"),
        row(4, "flushing", "old"),
        row(5, "done", "old"),
        row(6, "failed", null),
        row(7, "cancelled", "old"),
      ]),
    ).toEqual([1, 2, 6]);
  });
  test("no desired settingId cancels nothing", () => {
    expect(
      supersededPraiseRowIds(
        { enabled: true, settingId: null, present: true },
        [row(1, "failed", "old")],
      ),
    ).toEqual([]);
  });
  test("superseded error is not a lastError", () => {
    expect(isSupersededPraiseError(PRAISE_SUPERSEDED_ERROR)).toBe(true);
    expect(
      pickWriteQueueLastError([
        { id: 9, status: "cancelled", error: PRAISE_SUPERSEDED_ERROR },
      ]),
    ).toBe("");
    expect(
      pickWriteQueueLastError([
        { id: 9, status: "cancelled", error: PRAISE_SUPERSEDED_ERROR },
        { id: 3, status: "failed", error: "real failure" },
      ]),
    ).toBe("real failure");
  });
});

describe("runMigrateLegacyPraise (behaviour)", () => {
  function deps(events: string[], over: Record<string, unknown> = {}) {
    return {
      mintSettingId: () => "mig-1",
      persist: async (enabled: boolean, settingId: string) => {
        events.push(`persist:${enabled}:${settingId}`);
      },
      enqueue: async (enabled: boolean, settingId: string) => {
        events.push(`enqueue:${enabled}:${settingId}`);
      },
      markEnqueueFailed: async () => { events.push("mark"); },
      clearEnqueueFailed: async () => { events.push("clear"); },
      maybeAutoFlush: async () => { events.push("flush"); },
      ...over,
    };
  }
  const legacy = { enabled: true, settingId: null, present: true };
  test("success: persist -> enqueue -> clear -> flush", async () => {
    const events: string[] = [];
    await expect(runMigrateLegacyPraise(deps(events), legacy)).resolves.toEqual({
      enabled: true, settingId: "mig-1", present: true,
    });
    expect(events).toEqual(["persist:true:mig-1", "enqueue:true:mig-1", "clear", "flush"]);
  });
  test("enqueue throws after persist: marker written, error propagates", async () => {
    const events: string[] = [];
    await expect(
      runMigrateLegacyPraise(
        deps(events, {
          enqueue: async () => { events.push("enqueue"); throw new Error("queue down"); },
        }),
        legacy,
      ),
    ).rejects.toThrow("queue down");
    // Marker preserves enqueue-failed semantics for the next read
    // (desired now carries a settingId, migration will not rerun).
    expect(events).toEqual(["persist:true:mig-1", "enqueue", "mark"]);
  });
  test("persist throws: no marker, nothing enqueued", async () => {
    const events: string[] = [];
    await expect(
      runMigrateLegacyPraise(
        deps(events, {
          persist: async () => { throw new Error("db down"); },
        }),
        legacy,
      ),
    ).rejects.toThrow("db down");
    expect(events).toEqual([]);
  });
});

describe("praise poll cap (behaviour)", () => {
  const MIN = 60 * 1000;
  test("retry after >5min idle in failed gets a fresh window", () => {
    const st = newPraisePollState();
    praisePollObserve(st, "failed", true, 0);
    // Idle in failed past the cap; retry click (enabled unchanged)
    // resets via mutate, then pending is observed.
    praisePollReset(st, 10 * MIN);
    praisePollObserve(st, "pending", true, 10 * MIN);
    expect(praisePollInterval(st, "pending", 10 * MIN + 1000)).toBe(6000);
    expect(praisePollInterval(st, "pending", 14 * MIN)).toBe(6000);
    expect(praisePollInterval(st, "pending", 16 * MIN)).toBe(false);
  });
  test("entering pending from failed resets even without mutate reset", () => {
    const st = newPraisePollState();
    praisePollObserve(st, "pending", true, 0);
    praisePollObserve(st, "failed", true, 6 * MIN);
    praisePollObserve(st, "pending", true, 12 * MIN);
    expect(praisePollInterval(st, "pending", 13 * MIN)).toBe(6000);
  });
  test("continuous pending does not extend the cap; non-pending never polls", () => {
    const st = newPraisePollState();
    praisePollObserve(st, "pending", false, 0);
    praisePollObserve(st, "flushing", false, 4 * MIN);
    expect(praisePollInterval(st, "flushing", 4 * MIN)).toBe(6000);
    expect(praisePollInterval(st, "flushing", 6 * MIN)).toBe(false);
    expect(praisePollInterval(st, "failed", 1000)).toBe(false);
    expect(praisePollInterval(st, "", 1000)).toBe(false);
    expect(praisePollInterval(st, undefined, 1000)).toBe(false);
  });
});
