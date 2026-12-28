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
// serverLogic.ts and are exercised directly; actions.ts/App.tsx
// cannot be imported here (space SDK tarball), so their wiring is
// pinned by source assertions.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  boolSettingReceiptNoteOk,
  parseBoolSettingEnabled,
} from "../server/src/serverLogic";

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
  test("app_state persistence defaults OFF, enqueue payload stays unique", () => {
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
    expect(enqueue).toContain('kind: "praise-memory-setting"');
    expect(enqueue).toContain('dedupeKey: "praise-memory-setting"');
    expect(enqueue).toContain("version: 1");
    expect(enqueue).toContain("settingId: crypto.randomUUID()");
    expect(enqueue).toContain("setAt: new Date().toISOString()");
    expect(enqueue).toContain("明确夸奖时记录被夸内容");
  });
  test("get/set actions are owner-only and persist before enqueue", () => {
    const start = ACTIONS.indexOf("getPraiseMemorySetting: defineAction({");
    expect(start).toBeGreaterThan(-1);
    const block = ACTIONS.slice(
      start,
      ACTIONS.indexOf("getInventoryScope: defineAction({", start),
    );
    expect(block).toContain("setPraiseMemorySetting: defineAction({");
    expect(block.match(/isOwner\(ctx\)/g)?.length).toBe(2);
    expect(block).toContain("enabled: false");
    expect(block).toContain(
      'await appStateSet(ctx, PRAISE_MEMORY_STATE_KEY, args.enabled ? "1" : "0");',
    );
    expect(block).toContain("await enqueuePraiseMemorySetting(ctx, args.enabled);");
    expect(block).toContain("await maybeAutoFlushWriteQueue(ctx);");
    expect(block).toContain("praise-memory.json");
    expect(block).toContain("默认");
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
    expect(APP).toContain("const praiseEnabled = praiseQuery.data?.enabled ?? false;");
    expect(APP).toContain('aria-label="夸奖记忆开关"');
    expect(APP).toContain("夸奖记忆");
    expect(APP).toContain("明确夸奖时记录被夸内容");
    expect(APP).toContain("默认关闭");
    expect(APP).toContain("~/workspace/memory-tools/praise-memory.json");
    expect(APP).toContain("当前：开（记录被夸内容）");
    expect(APP).toContain("当前：关（不记录）");
  });
});
