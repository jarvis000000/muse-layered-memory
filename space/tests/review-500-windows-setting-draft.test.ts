// Review round: 500-row windows (pending pushes / write queue),
// setting concurrency serialization + side-effect consistency,
// draft discard, image token CAS / spawn fake-running, hook
// toggle optimism, client batch caps. Pure helpers are exercised
// directly; actions.ts/App.tsx wiring is pinned by text
// assertions (actions.ts pulls in the space SDK).
import { describe, expect, test } from "bun:test";
import { readSourceConcat } from "./sourceText";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  SETTING_SUPERSEDED_ERROR,
  buildWriteQueuePreviewItem,
  createKeyedSerializer,
  supersededSettingRowIds,
  writeOpCancelledKind,
} from "../server/src/serverLogic.ts";
import {
  DELETE_BACKUPS_BATCH_MAX,
  DELETE_LINES_BATCH_MAX,
  WHITELIST_ADD_BATCH_MAX,
  chunkArray,
} from "../client/src/batch.ts";
import {
  effectiveScopeAdded,
  isScopeDraftDirty,
  type ScopeDraftState,
} from "../client/src/inventoryScopeDraft.ts";

const ACTIONS = readSourceConcat("server/src/actions.ts", "server/src/actions", "server/src/domain");
const APP = readSourceConcat("client/src/App.tsx", "client/src/types.ts", "client/src/lib", "client/src/components", "client/src/panels");
const APPLY = readFileSync(
  join(import.meta.dir, "../tools/apply_write_queue.py"),
  "utf8",
);

const tick = () => new Promise((r) => setTimeout(r, 1));

describe("createKeyedSerializer", () => {
  test("same key runs strictly serially in call order", async () => {
    const s = createKeyedSerializer();
    const order: string[] = [];
    const slow = s.run("k", async () => {
      await tick();
      order.push("a");
      return 1;
    });
    const fast = s.run("k", async () => {
      order.push("b");
      return 2;
    });
    expect(await Promise.all([slow, fast])).toEqual([1, 2]);
    expect(order).toEqual(["a", "b"]);
  });

  test("different keys run in parallel", async () => {
    const s = createKeyedSerializer();
    const order: string[] = [];
    const a = s.run("k1", async () => {
      await tick();
      order.push("a");
    });
    const b = s.run("k2", async () => {
      order.push("b");
    });
    await Promise.all([a, b]);
    expect(order).toEqual(["b", "a"]);
  });

  test("a rejection does not poison the chain", async () => {
    const s = createKeyedSerializer();
    await expect(
      s.run("k", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await s.run("k", async () => 42)).toBe(42);
  });
});

describe("supersededSettingRowIds", () => {
  const row = (id: number, status: string, settingId?: string) => ({
    id,
    status,
    payloadJson:
      settingId === undefined ? "not json" : JSON.stringify({ settingId }),
  });
  test("old pending/failed rows are superseded, desired/flushing kept", () => {
    expect(
      supersededSettingRowIds("new", [
        row(1, "pending", "old"),
        row(2, "failed", "old"),
        row(3, "pending", "new"),
        row(4, "flushing", "old"),
        row(5, "done", "old"),
        row(6, "failed"),
      ]),
    ).toEqual([1, 2, 6]);
  });
  test("no desired settingId cancels nothing", () => {
    expect(supersededSettingRowIds(null, [row(1, "failed", "old")])).toEqual(
      [],
    );
  });
  test("generic superseded error is a superseded cancellation", () => {
    expect(
      writeOpCancelledKind({
        status: "cancelled",
        error: SETTING_SUPERSEDED_ERROR,
      }),
    ).toBe("superseded");
  });
  test("preview label: praise keeps its wording, others generic", () => {
    const base = {
      id: 1,
      summary: "s",
      status: "cancelled",
      createdAt: new Date(0),
      updatedAt: new Date(0),
      attempts: 1,
      error: SETTING_SUPERSEDED_ERROR,
      payloadJson: "{}",
    };
    const fmt = () => "";
    expect(
      buildWriteQueuePreviewItem(
        { ...base, kind: "evidence-card-setting" },
        fmt,
      ).statusLabel,
    ).toBe("已取消（被更新设置取代）");
    expect(
      buildWriteQueuePreviewItem(
        {
          ...base,
          kind: "praise-memory-setting",
          error: "superseded by newer praise setting",
        },
        fmt,
      ).statusLabel,
    ).toBe("已取消（被更新的夸奖开关取代）");
  });
});

describe("client batch caps", () => {
  test("caps mirror server schemas", () => {
    expect(DELETE_LINES_BATCH_MAX).toBe(500);
    expect(WHITELIST_ADD_BATCH_MAX).toBe(1000);
    expect(DELETE_BACKUPS_BATCH_MAX).toBe(500);
  });
  test("chunkArray splits in order, defends bad size", () => {
    const items = Array.from({ length: 1201 }, (_, i) => i);
    const chunks = chunkArray(items, 500);
    expect(chunks.map((c) => c.length)).toEqual([500, 500, 201]);
    expect(chunks.flat()).toEqual(items);
    expect(chunkArray([1, 2], 0)).toEqual([[1], [2]]);
    expect(chunkArray([], 500)).toEqual([]);
  });
});

describe("500-window wiring pins", () => {
  test("claimablePushes filters outstanding in SQL, no 500 cap", () => {
    const seg = ACTIONS.slice(
      ACTIONS.indexOf("async function claimablePushes"),
      ACTIONS.indexOf("async function sweepPendingPushes"),
    );
    expect(seg).toContain('ne(schema.pendingPushes.status, "pushed")');
    expect(seg).toContain('ne(schema.pendingPushes.kind, "update-main-chat")');
    expect(seg).not.toContain(".limit(500)");
  });
  test("sweep queries candidates by condition with notExists", () => {
    const seg = ACTIONS.slice(
      ACTIONS.indexOf("async function sweepPendingPushes"),
      ACTIONS.indexOf("/* ---------------- 图片路径预览"),
    );
    expect(seg).toContain("notExists(");
    expect(seg).not.toContain(".limit(500)");
  });
  test("flush loads active rows only and claims at most one batch", () => {
    const seg = ACTIONS.slice(
      ACTIONS.indexOf("async function flushWriteQueue"),
      ACTIONS.indexOf("async function maybeAutoFlushWriteQueue"),
    );
    expect(seg).toContain("loadActiveRows");
    expect(seg).toContain(".slice(0, WRITE_BATCH_MAX)");
    expect(seg).not.toContain("loadAllRows");
    expect(ACTIONS).toContain("const WRITE_BATCH_MAX = 500;");
  });
  test("stranded check and snapshot overlay have no history window", () => {
    const stranded = ACTIONS.slice(
      ACTIONS.indexOf("async function maybeFlushStrandedWriteQueue"),
      ACTIONS.indexOf("async function applyPendingWriteOpsToSnapshot"),
    );
    expect(stranded).not.toContain(".limit(500)");
    const overlay = ACTIONS.slice(
      ACTIONS.indexOf("async function applyPendingWriteOpsToSnapshot"),
      ACTIONS.indexOf("async function startSnapshotRefresh"),
    );
    expect(overlay).toContain("sortOverlayOps(");
    expect(overlay).not.toContain(".limit(500)");
  });
  test("stopRuns and refresh dedupe query their defining condition", () => {
    const stop = ACTIONS.slice(
      ACTIONS.indexOf("stopRuns: defineAction"),
      ACTIONS.indexOf("saveTaskResult: defineAction"),
    );
    expect(stop).not.toContain(".limit(500)");
    expect(ACTIONS).toContain('eq(schema.taskRuns.status, "running")');
  });
});

describe("setting serialization + side effects pins", () => {
  test("get/set of every setting and hook toggle are serialized", () => {
    for (const key of [
      'keyedSerializer.run("setting:evidence"',
      'keyedSerializer.run("setting:praise"',
      'keyedSerializer.run("setting:inventory"',
      "keyedSerializer.run(`hook:${args.hookId}`",
      "keyedSerializer.run(`image:${path}`",
    ]) {
      expect(ACTIONS).toContain(key);
    }
    // Both get and set per setting: at least two runs per key.
    for (const key of ["setting:evidence", "setting:praise", "setting:inventory"]) {
      expect(ACTIONS.split(`keyedSerializer.run("${key}"`).length - 1).toBe(2);
    }
  });
  test("setting reads never migrate or write (legacy/corrupt)", () => {
    // Read paths produce no write side effects: no legacy
    // migration on get, corrupt desired state errors with the
    // raw value preserved instead of syncing an invented default.
    expect(ACTIONS).not.toContain("migrateLegacy");
    expect(ACTIONS).not.toContain("let persisted = false;");
    expect(ACTIONS).toContain("desired.corrupt");
    expect(ACTIONS).toContain("state.corrupt");
    expect(ACTIONS).toContain("已保留原值未覆盖");
  });
  test("superseded sweep covers all setting kinds", () => {
    // Pre-dispatch in flushWriteQueue (all kinds), never on the
    // read path (load*PendingStatus is side-effect free).
    expect(ACTIONS).toContain("cancelSupersededSettingOps(ctx, beforeCancel)");
    expect(ACTIONS).not.toContain("cancelSupersededPraiseOps");
    const loadStatus = ACTIONS.slice(
      ACTIONS.indexOf("async function loadEvidencePendingStatus"),
      ACTIONS.indexOf("async function enqueueEvidenceCardSetting"),
    );
    expect(loadStatus).not.toContain("cancelSupersededSettingOps");
    expect(loadStatus).not.toContain("appStateSet");
  });
});

describe("image token CAS / spawn pins", () => {
  test("store and fail transitions CAS on pending+token", () => {
    expect(ACTIONS).toContain("async function failImagePreviewCas");
    expect(ACTIONS).toContain("eq(schema.imagePreviews.token, expectedToken)");
    expect(ACTIONS).toContain("eq(schema.imagePreviews.token, token)");
    // The only path-only image query left is the row SELECT;
    // every update transition carries status+token.
    expect(
      ACTIONS.split(".where(eq(schema.imagePreviews.path, path));").length - 1,
    ).toBe(1);
  });
  test("spawn throw marks run/image failed, never fake running", () => {
    expect(ACTIONS).toContain("async function failSpawnedRun");
    expect(ACTIONS.split("failSpawnedRun(ctx, run.id, token").length - 1).toBe(2);
    expect(ACTIONS).toContain("failImagePreviewCas(\n            ctx, path, token, error,");
  });
});

describe("hook optimism pins", () => {
  test("overview keeps desiredEnabled while receipt pending", () => {
    expect(ACTIONS).toContain("desiredEnabled: desired.has(h.id)");
    expect(ACTIONS).not.toContain("desired.get(h.id) !== h.enabled");
  });
  test("client success keeps desired, failure keeps previous desired", () => {
    expect(APP).toContain("{ ...h, enabled, desiredEnabled: enabled }");
    expect(APP).not.toContain("desiredEnabled: null }");
    expect(APP).not.toContain(
      "desiredEnabled: enabled === h.enabled ? null : enabled",
    );
    expect(APP).toContain("(hook.desiredEnabled ?? hook.enabled)");
  });
});

describe("draft discard pins", () => {
  test("file navigation is guarded, save race keeps newer draft", () => {
    expect(APP).toContain("const guardNavigate = (action: () => void)");
    expect(APP).toContain("onBack={() => guardNavigate(onBack)}");
    expect(APP).toContain("onOpenPath={(p) => guardNavigate(() => onOpenPath(p))}");
    expect(APP).toContain(
      "draftRef.current !== null && draftRef.current !== content",
    );
    expect(APP).toContain('window.addEventListener("beforeunload"');
  });
  test("inventory dirty is content-based; save folds uncommitted input", () => {
    const base: ScopeDraftState = {
      serverAdded: ["notes/"],
      serverRemoved: ["d1"],
      draftAdded: null,
      draftRemoved: null,
      newEntry: "",
      editIndex: -1,
      editValue: "",
    };
    expect(isScopeDraftDirty(base)).toBe(false);
    // Draft reverted to the server state is not dirty (the old
    // draft-exists check stayed dirty and re-saved identical).
    expect(
      isScopeDraftDirty({
        ...base,
        draftAdded: ["notes/"],
        draftRemoved: ["d1"],
      }),
    ).toBe(false);
    // Typed-but-not-added entry: dirty, and the effective save
    // list includes it (saving used to drop it silently).
    const typed = { ...base, newEntry: "  extra.md " };
    expect(isScopeDraftDirty(typed)).toBe(true);
    expect(effectiveScopeAdded(typed)).toEqual(["notes/", "extra.md"]);
    // Typed duplicate of an existing entry folds to no change.
    expect(isScopeDraftDirty({ ...base, newEntry: "notes/" })).toBe(false);
    // In-progress inline edit: dirty only when it changes the
    // entry, and the effective list carries the edited value.
    const editing = { ...base, editIndex: 0, editValue: "other/" };
    expect(isScopeDraftDirty(editing)).toBe(true);
    expect(effectiveScopeAdded(editing)).toEqual(["other/"]);
    expect(
      isScopeDraftDirty({ ...base, editIndex: 0, editValue: "notes/" }),
    ).toBe(false);
    // Removed-default draft differing from server is dirty.
    expect(isScopeDraftDirty({ ...base, draftRemoved: [] })).toBe(true);
    // Save-race guard wiring remains (newer in-flight edits
    // survive the success callback).
    expect(APP).toContain("same(draftRef.current.added, vars.added)");
    expect(APP).toContain("effectiveScopeAdded(draftState)");
  });
});

describe("batch chunking pins", () => {
  test("client mutations chunk at schema caps", () => {
    expect(APP).toContain("chunkArray(args.names, DELETE_BACKUPS_BATCH_MAX)");
    expect(APP).toContain("chunkArray(unique, WHITELIST_ADD_BATCH_MAX)");
    expect(APP).toContain("chunkArray(items, DELETE_LINES_BATCH_MAX)");
  });
  test("apply merged-payload caps aligned", () => {
    expect(APPLY).toContain("len(entries_in) > 10000");
    expect(APPLY).toContain("len(raw_stages) > 5000");
    expect(APPLY).toContain("len(names) > 10000");
    // Ops-per-batch cap stays aligned with flush claim cap.
    expect(APPLY).toContain("len(ops) > 500");
  });
});
