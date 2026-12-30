// Write-queue flushing-failure transition + pending-mirror
// identity tests.
//
// The partial unique index allows ONE pending/failed row per
// dedupeKey, so a flushing op that fails while a newer payload
// is queued behind it cannot become "failed" — that UPDATE used
// to throw a unique-index conflict out of expire/summary/flush/
// receipt paths. The shared transition (failFlushingWriteOps in
// actions.ts) computes the verdict inside the single UPDATE via
// the production CASE fragments (flushingFailureCaseSql, built
// from flushingFailureTransition); here those exact fragments
// are executed against in-memory SQLite with the real index and
// the real production error strings (readonly refusal, stale-
// expire timeout, superseded-by-queued with the original
// reason), so the cancelled-instead-of-conflict behaviour is
// proven, not pinned. The chained-kind sibling repair
// (save-file baseHash rewrite, delete-lines stage prepend) is
// behaviour-tested through mergeFlushingFailureSiblingPayload;
// actions.ts wiring that cannot be imported (space SDK) is
// pinned by source assertions at the bottom.
import { describe, expect, test } from "bun:test";
import { readSourceConcat } from "./sourceText";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readonlyWriteError } from "../server/src/pathPolicy.ts";
import {
  WRITE_OP_FLUSH_TIMEOUT_ERROR,
  WRITE_OP_SUPERSEDED_BY_QUEUED_ERROR,
  buildDeleteFileOp,
  crossSiblingAlreadyRepaired,
  deleteFileBaseFromPendingSave,
  flushingDeleteLinesResidual,
  flushingFailureCaseSql,
  flushingFailureCrossVerdict,
  flushingFailureTransition,
  mergeFlushingFailureSiblingPayload,
  pendingMirrorStateKey,
  pickWriteQueueLastError,
  queuedSiblingGuardSql,
  samePendingMirrorState,
  supersededByQueuedError,
} from "../server/src/serverLogic.ts";

const ACTIONS = readSourceConcat("server/src/actions.ts", "server/src/actions", "server/src/domain");

describe("flushing failure transition decision", () => {
  test("no queued sibling: failed, retained for retry", () => {
    expect(
      flushingFailureTransition({ readonly: false, hasQueuedSibling: false }),
    ).toEqual({ status: "failed", supersededByQueued: false });
  });
  test("queued sibling: cancelled as superseded-by-queued", () => {
    expect(
      flushingFailureTransition({ readonly: false, hasQueuedSibling: true }),
    ).toEqual({ status: "cancelled", supersededByQueued: true });
  });
  test("readonly target: cancelled terminally either way", () => {
    expect(
      flushingFailureTransition({ readonly: true, hasQueuedSibling: false }),
    ).toEqual({ status: "cancelled", supersededByQueued: false });
    expect(
      flushingFailureTransition({ readonly: true, hasQueuedSibling: true }),
    ).toEqual({ status: "cancelled", supersededByQueued: false });
  });
  test("superseded-by-queued is never the summary lastError", () => {
    expect(
      pickWriteQueueLastError([
        {
          id: 2,
          status: "cancelled",
          error: `${WRITE_OP_SUPERSEDED_BY_QUEUED_ERROR}（原失败原因：落盘超时）`,
        },
      ]),
    ).toBe("");
    // A real failed error still wins over it.
    expect(
      pickWriteQueueLastError([
        { id: 1, status: "failed", error: "冲突：文件已变化" },
        {
          id: 2,
          status: "cancelled",
          error: `${WRITE_OP_SUPERSEDED_BY_QUEUED_ERROR}（原失败原因：x）`,
        },
      ]),
    ).toBe("冲突：文件已变化");
  });
});

describe("production CASE transition against the real unique index", () => {
  // The exact statement failFlushingWriteOps issues: production
  // CASE fragments (flushingFailureCaseSql) + production error
  // strings, one UPDATE, returning the landed status/error.
  const READONLY_ERROR = readonlyWriteError([
    "~/hooks/scripts/memory-snapshot-daily.sh",
  ]);
  const transition = (
    db: Database,
    id: number,
    opts: { readonly?: boolean; error?: string } = {},
  ) => {
    const caseSql = flushingFailureCaseSql({
      readonly: opts.readonly ?? false,
      readonlyError: READONLY_ERROR,
      error: opts.error ?? WRITE_OP_FLUSH_TIMEOUT_ERROR,
    });
    return db
      .query(
        `UPDATE write_queue SET
           status = ${caseSql.statusSql},
           error = ${caseSql.errorSql}
         WHERE id = ${id} AND status = 'flushing'
         RETURNING id, status, error`,
      )
      .all() as Array<{ id: number; status: string; error: string }>;
  };
  const makeDb = () => {
    const db = new Database(":memory:");
    db.run(
      "CREATE TABLE write_queue (id INTEGER PRIMARY KEY, dedupe_key TEXT, status TEXT, error TEXT)",
    );
    db.run(
      "CREATE UNIQUE INDEX write_queue_active_dedupe_key ON write_queue (dedupe_key) WHERE status IN ('pending', 'failed')",
    );
    return db;
  };

  test("flushing + queued sibling cancels instead of conflicting", () => {
    const db = makeDb();
    db.run("INSERT INTO write_queue VALUES (1, 'save-file:a', 'flushing', '')");
    db.run("INSERT INTO write_queue VALUES (2, 'save-file:a', 'pending', '')");
    // Becoming failed here would violate the unique index; the
    // CASE verdict cancels the old payload (recording the
    // original timeout reason) and the queued newer payload
    // stands.
    expect(transition(db, 1)).toEqual([
      {
        id: 1,
        status: "cancelled",
        error: supersededByQueuedError(WRITE_OP_FLUSH_TIMEOUT_ERROR),
      },
    ]);
    const sibling = db
      .query("SELECT status FROM write_queue WHERE id = 2")
      .all() as Array<{ status: string }>;
    expect(sibling).toEqual([{ status: "pending" }]);
    db.close();
  });

  test("failed sibling also supersedes; other keys do not", () => {
    const db = makeDb();
    db.run("INSERT INTO write_queue VALUES (1, 'k1', 'flushing', '')");
    db.run("INSERT INTO write_queue VALUES (2, 'k1', 'failed', 'old')");
    db.run("INSERT INTO write_queue VALUES (3, 'k2', 'flushing', '')");
    db.run("INSERT INTO write_queue VALUES (4, 'k3', 'pending', '')");
    expect(transition(db, 1)[0]?.status).toBe("cancelled");
    // k2 has no queued sibling (k3's pending is another key):
    // plain failed-retained with the production timeout error.
    expect(transition(db, 3)).toEqual([
      { id: 3, status: "failed", error: WRITE_OP_FLUSH_TIMEOUT_ERROR },
    ]);
    db.close();
  });

  test("done/cancelled siblings never supersede", () => {
    const db = makeDb();
    db.run("INSERT INTO write_queue VALUES (1, 'k', 'flushing', '')");
    db.run("INSERT INTO write_queue VALUES (2, 'k', 'done', '')");
    db.run("INSERT INTO write_queue VALUES (3, 'k', 'cancelled', '')");
    expect(transition(db, 1)[0]?.status).toBe("failed");
    db.close();
  });

  test("readonly verdict wins over the sibling probe, exact refusal error", () => {
    const db = makeDb();
    db.run("INSERT INTO write_queue VALUES (1, 'k', 'flushing', '')");
    db.run("INSERT INTO write_queue VALUES (2, 'k', 'pending', '')");
    expect(transition(db, 1, { readonly: true })).toEqual([
      { id: 1, status: "cancelled", error: READONLY_ERROR },
    ]);
    db.close();
  });

  test("CASE verdict agrees with flushingFailureTransition in all combos", () => {
    for (const readonly of [false, true]) {
      for (const siblingStatus of [null, "pending", "failed"] as const) {
        const db = makeDb();
        db.run("INSERT INTO write_queue VALUES (1, 'k', 'flushing', '')");
        if (siblingStatus) {
          db.run(
            `INSERT INTO write_queue VALUES (2, 'k', '${siblingStatus}', '')`,
          );
        }
        const decision = flushingFailureTransition({
          readonly,
          hasQueuedSibling: siblingStatus !== null,
        });
        const landed = transition(db, 1, { readonly })[0];
        expect(landed?.status).toBe(decision.status);
        if (decision.supersededByQueued) {
          expect(landed?.error).toBe(
            supersededByQueuedError(WRITE_OP_FLUSH_TIMEOUT_ERROR),
          );
        }
        db.close();
      }
    }
  });

  test("error text with quotes survives the SQL literal", () => {
    const db = makeDb();
    db.run("INSERT INTO write_queue VALUES (1, 'k', 'flushing', '')");
    const error = "落盘脚本执行失败：it's a 'quoted' failure（未注明原因）";
    expect(transition(db, 1, { error })).toEqual([
      { id: 1, status: "failed", error },
    ]);
    db.close();
  });
});

describe("sibling payload repair (chained kinds)", () => {
  const sha256 = (text: string) =>
    new Bun.CryptoHasher("sha256").update(text).digest("hex");

  test("save-file: sibling baseHash rewritten to the flushing base", () => {
    // Flushing save v1 (base H0); sibling v2 saved against v1, so
    // its baseHash is H1. The flushing op failed without landing:
    // the sibling must re-base onto H0 or it conflicts forever.
    const flushing = JSON.stringify({
      path: "~/memory/topics/a.md",
      content: "v1",
      baseHash: "h0",
      newHash: "h1",
    });
    const sibling = JSON.stringify({
      path: "~/memory/topics/a.md",
      content: "v2",
      baseHash: "h1",
      newHash: "h2",
    });
    const merged = mergeFlushingFailureSiblingPayload({
      kind: "save-file",
      flushingPayloadJson: flushing,
      siblingPayloadJson: sibling,
    });
    expect(merged).not.toBeNull();
    const payload = JSON.parse(merged!.payloadJson) as Record<
      string,
      unknown
    >;
    expect(payload.baseHash).toBe("h0");
    expect(payload.content).toBe("v2");
    expect(payload.newHash).toBe("h2");
    // payloadHash is recomputed over the repaired payload by the
    // caller; it must differ from the sibling's old hash.
    expect(sha256(merged!.payloadJson)).not.toBe(sha256(sibling));
    // Already on the flushing base: nothing to repair.
    expect(
      mergeFlushingFailureSiblingPayload({
        kind: "save-file",
        flushingPayloadJson: flushing,
        siblingPayloadJson: merged!.payloadJson,
      }),
    ).toBeNull();
  });

  test("save-file: empty flushing base re-arms recreate markers", () => {
    const merged = mergeFlushingFailureSiblingPayload({
      kind: "save-file",
      flushingPayloadJson: JSON.stringify({
        path: "~/memory/topics/a.md",
        content: "v1",
        baseHash: "",
        baseMissing: true,
        createIfMissing: true,
      }),
      siblingPayloadJson: JSON.stringify({
        path: "~/memory/topics/a.md",
        content: "v2",
        baseHash: "h1",
      }),
    });
    const payload = JSON.parse(merged!.payloadJson) as Record<
      string,
      unknown
    >;
    expect(payload.baseHash).toBe("");
    expect(payload.baseMissing).toBe(true);
    expect(payload.createIfMissing).toBe(true);
  });

  test("delete-lines: flushing stages prepended, items/summary recounted", () => {
    const stage = (base: string, after: string, text: string) => ({
      path: "~/memory/topics/a.md",
      baseHash: base,
      afterHash: after,
      items: [
        {
          hash: `hash-${text}`,
          path: "~/memory/topics/a.md",
          line: 3,
          text,
          contextHash: `ctx-${text}`,
        },
      ],
    });
    const flushingStage = stage("h0", "h1", "first");
    const siblingStage = stage("h1", "h2", "second");
    const sibling = JSON.stringify({
      version: 2,
      items: siblingStage.items,
      stages: [siblingStage],
    });
    const merged = mergeFlushingFailureSiblingPayload({
      kind: "delete-lines",
      flushingPayloadJson: JSON.stringify({
        version: 2,
        items: flushingStage.items,
        stages: [flushingStage],
      }),
      siblingPayloadJson: sibling,
    });
    expect(merged).not.toBeNull();
    const payload = JSON.parse(merged!.payloadJson) as {
      items: unknown[];
      stages: unknown[];
    };
    expect(payload.stages).toEqual([flushingStage, siblingStage]);
    expect(payload.items).toHaveLength(2);
    expect(merged!.summary).toContain("删除限制文案 2 条");
    expect(sha256(merged!.payloadJson)).not.toBe(sha256(sibling));
    // Idempotent: an already-prepended sibling is not repaired
    // a second time.
    expect(
      mergeFlushingFailureSiblingPayload({
        kind: "delete-lines",
        flushingPayloadJson: JSON.stringify({
          version: 2,
          items: flushingStage.items,
          stages: [flushingStage],
        }),
        siblingPayloadJson: merged!.payloadJson,
      }),
    ).toBeNull();
  });

  test("save-file: repaired sibling accepts landed AND not-landed disk", () => {
    // Real sha256 chain: flushing v1 (base H0, result H1),
    // sibling v2 based on H1. Failure does not prove v1 never
    // landed, so the repair must carry H1 in altBaseHashes —
    // base-only rewrite wedged the already-landed case.
    const h0 = sha256("v0");
    const h1 = sha256("v1");
    const flushing = JSON.stringify({
      path: "~/memory/topics/a.md", content: "v1",
      baseHash: h0, newHash: h1,
    });
    const sibling = JSON.stringify({
      path: "~/memory/topics/a.md", content: "v2",
      baseHash: h1, newHash: sha256("v2"),
    });
    const merged = mergeFlushingFailureSiblingPayload({
      kind: "save-file",
      flushingPayloadJson: flushing,
      siblingPayloadJson: sibling,
    });
    const payload = JSON.parse(merged!.payloadJson) as Record<string, unknown>;
    expect(payload.baseHash).toBe(h0);
    expect(payload.altBaseHashes).toEqual([h1]);
    // Idempotent: repairing the repaired sibling is a no-op.
    expect(mergeFlushingFailureSiblingPayload({
      kind: "save-file",
      flushingPayloadJson: flushing,
      siblingPayloadJson: merged!.payloadJson,
    })).toBeNull();
    // A sibling based on a third state was not chained on this
    // op: never blindly re-base it.
    expect(mergeFlushingFailureSiblingPayload({
      kind: "save-file",
      flushingPayloadJson: flushing,
      siblingPayloadJson: JSON.stringify({
        path: "~/memory/topics/a.md", content: "vx",
        baseHash: sha256("external"), newHash: sha256("vx"),
      }),
    })).toBeNull();
  });

  test("queuedSiblingGuardSql binds cancellation to the repaired state", () => {
    const db = new Database(":memory:");
    db.run(`CREATE TABLE write_queue (
      id INTEGER PRIMARY KEY, dedupe_key TEXT, status TEXT,
      payload_hash TEXT)`);
    const hash = "a".repeat(64);
    db.run("INSERT INTO write_queue VALUES (1, 'k', 'flushing', '')");
    const guard = (sibling: { id: number; payloadHash: string } | null) =>
      (db.query(
        `SELECT count(*) AS n FROM write_queue WHERE id = 1 AND ${queuedSiblingGuardSql(sibling)}`,
      ).get() as { n: number }).n;
    // No sibling seen: guard holds only while none appears.
    expect(guard(null)).toBe(1);
    db.run(`INSERT INTO write_queue VALUES (2, 'k', 'pending', '${hash}')`);
    expect(guard(null)).toBe(0);
    // Exact repaired sibling: holds; replaced payload: misses.
    expect(guard({ id: 2, payloadHash: hash })).toBe(1);
    db.run(`UPDATE write_queue SET payload_hash = '${"b".repeat(64)}' WHERE id = 2`);
    expect(guard({ id: 2, payloadHash: hash })).toBe(0);
    // Claimed sibling no longer counts as queued.
    db.run(`UPDATE write_queue SET status = 'flushing', payload_hash = '${hash}' WHERE id = 2`);
    expect(guard({ id: 2, payloadHash: hash })).toBe(0);
    // Malformed guard inputs never match.
    expect(queuedSiblingGuardSql({ id: 0, payloadHash: hash })).toBe("1 = 0");
    expect(queuedSiblingGuardSql({ id: 2, payloadHash: "x'; drop" })).toBe("1 = 0");
    db.close();
  });

  test("other kinds and malformed payloads need no repair", () => {
    for (const kind of ["pending-mirror", "whitelist-sync", "delete-file"]) {
      expect(
        mergeFlushingFailureSiblingPayload({
          kind,
          flushingPayloadJson: JSON.stringify({ baseHash: "h0" }),
          siblingPayloadJson: JSON.stringify({ baseHash: "h1" }),
        }),
      ).toBeNull();
    }
    expect(
      mergeFlushingFailureSiblingPayload({
        kind: "save-file",
        flushingPayloadJson: "{nope",
        siblingPayloadJson: JSON.stringify({ content: "v2" }),
      }),
    ).toBeNull();
    expect(
      mergeFlushingFailureSiblingPayload({
        kind: "delete-lines",
        flushingPayloadJson: JSON.stringify({ stages: [{ path: "x" }] }),
        siblingPayloadJson: JSON.stringify({ stages: [] }),
      }),
    ).toBeNull();
  });
});

describe("two-level chained repair keeps the first link's alternates", () => {
  const H = (c: string) => c.repeat(64);
  const repair = (
    flushingKind: string,
    siblingKind: string,
    flushing: unknown,
    sibling: unknown,
  ) => {
    const merged = mergeFlushingFailureSiblingPayload({
      kind: flushingKind,
      flushingKind,
      siblingKind,
      flushingPayloadJson: JSON.stringify(flushing),
      siblingPayloadJson: JSON.stringify(sibling),
    });
    expect(merged).not.toBeNull();
    return JSON.parse(merged!.payloadJson) as Record<string, unknown>;
  };

  test("save -> save -> save: third op accepts every proven state", () => {
    // A: h0 -> h1 flushing fails, B (based on h1) repaired.
    const b = repair(
      "save-file",
      "save-file",
      { path: "~/a.md", content: "v1", baseHash: H("0"), newHash: H("1") },
      { path: "~/a.md", content: "v2", baseHash: H("1"), newHash: H("2") },
    );
    expect(b.baseHash).toBe(H("0"));
    expect(b.altBaseHashes).toEqual([H("1")]);
    // B' now flushing fails, C (based on h2) repaired: disk may
    // hold h0 (neither landed), h1 (A landed, B did not) or h2
    // (B landed, receipt lost). Dropping altOf(B') lost h1.
    const c = repair("save-file", "save-file", b, {
      path: "~/a.md", content: "v3", baseHash: H("2"), newHash: H("3"),
    });
    expect(c.baseHash).toBe(H("0"));
    expect(c.altBaseHashes).toContain(H("2"));
    expect(c.altBaseHashes).toContain(H("1"));
  });

  test("save -> delete-file -> save: recreate accepts the first save's result", () => {
    const del = repair(
      "save-file",
      "delete-file",
      { path: "~/a.md", content: "v1", baseHash: H("0"), newHash: H("1") },
      { path: "~/a.md", baseHash: H("1") },
    );
    expect(del.baseHash).toBe(H("0"));
    expect(del.altBaseHashes).toEqual([H("1")]);
    // Delete flushing fails; recreate save queued behind it.
    // Disk: missing (delete landed), h0, or h1 (save landed,
    // delete did not) — all must be accepted.
    const back = repair("delete-file", "save-file", del, {
      path: "~/a.md", content: "back", baseHash: "",
      baseMissing: true, createIfMissing: true,
    });
    expect(back.baseHash).toBe(H("0"));
    expect(back.createIfMissing).toBe(true);
    expect(back.altBaseHashes).toContain(H("1"));
  });

  test("save -> delete-lines -> save: stage alternates and intermediates survive", () => {
    const stage = {
      path: "~/a.md", baseHash: H("1"), afterHash: H("2"),
      items: [{ contextHash: "x" }],
    };
    const lines = repair(
      "save-file",
      "delete-lines",
      { path: "~/a.md", content: "v1", baseHash: H("0"), newHash: H("1") },
      { version: 2, items: stage.items, stages: [stage] },
    );
    const repairedStage = (lines.stages as Array<Record<string, unknown>>)[0]!;
    expect(repairedStage.baseHash).toBe(H("0"));
    expect(repairedStage.altBaseHashes).toEqual([H("1")]);
    // Delete-lines flushing fails; save based on its result.
    const save = repair("delete-lines", "save-file", lines, {
      path: "~/a.md", content: "v3", baseHash: H("2"),
    });
    expect(save.baseHash).toBe(H("0"));
    expect(save.altBaseHashes).toContain(H("2"));
    expect(save.altBaseHashes).toContain(H("1"));
  });

  test("already-repaired sibling missing first-link alt is repaired again", () => {
    // Payload as the pre-union repair left it: base + result
    // alt, but the flushing op's own alternate dropped.
    const c = repair(
      "save-file",
      "save-file",
      {
        path: "~/a.md", content: "v2", baseHash: H("0"),
        newHash: H("2"), altBaseHashes: [H("1")],
      },
      {
        path: "~/a.md", content: "v3", baseHash: H("0"),
        newHash: H("3"), altBaseHashes: [H("2")],
      },
    );
    expect(c.altBaseHashes).toContain(H("2"));
    expect(c.altBaseHashes).toContain(H("1"));
    // Fully repaired: no-op.
    expect(
      mergeFlushingFailureSiblingPayload({
        kind: "save-file",
        flushingPayloadJson: JSON.stringify({
          path: "~/a.md", content: "v2", baseHash: H("0"),
          newHash: H("2"), altBaseHashes: [H("1")],
        }),
        siblingPayloadJson: JSON.stringify(c),
      }),
    ).toBeNull();
  });
});

describe("cross-kind multi-file delete-lines residual", () => {
  const H = (c: string) => c.repeat(64);
  const stage = (path: string, base: string, after: string) => ({
    path, baseHash: base, afterHash: after,
    items: [{ contextHash: `ctx-${path}`, path, line: 1, text: "x" }],
  });
  const flushing = JSON.stringify({
    version: 2,
    items: [],
    stages: [
      stage("~/a.md", H("a"), H("b")),
      stage("~/b.md", H("c"), H("d")),
    ],
  });

  test("subset covered: residual keeps the other file's stage", () => {
    const residual = flushingDeleteLinesResidual(flushing, ["~/a.md"]);
    expect(residual).not.toBeNull();
    const payload = JSON.parse(residual!.payloadJson) as {
      stages: Array<{ path: string }>;
      items: unknown[];
    };
    expect(payload.stages.map((s) => s.path)).toEqual(["~/b.md"]);
    expect(payload.items).toHaveLength(1);
    expect(residual!.summary).toContain("涉及 1 个文件");
  });

  test("all covered or none covered: no residual", () => {
    expect(
      flushingDeleteLinesResidual(flushing, ["~/a.md", "~/b.md"]),
    ).toBeNull();
    expect(flushingDeleteLinesResidual(flushing, [])).toBeNull();
    expect(flushingDeleteLinesResidual("{nope", ["~/a.md"])).toBeNull();
  });

  test("already-repaired detection works for delete-lines flushing", () => {
    expect(
      crossSiblingAlreadyRepaired({
        flushingKind: "delete-lines",
        flushingPayloadJson: flushing,
        siblingPayloadJson: JSON.stringify({
          path: "~/a.md", baseHash: H("a"), altBaseHashes: [H("b")],
        }),
      }),
    ).toBe(true);
    // Based on the stage result, not yet repaired.
    expect(
      crossSiblingAlreadyRepaired({
        flushingKind: "delete-lines",
        flushingPayloadJson: flushing,
        siblingPayloadJson: JSON.stringify({
          path: "~/a.md", baseHash: H("b"),
        }),
      }),
    ).toBe(false);
    // Save flushing: sibling on the flushing base counts.
    expect(
      crossSiblingAlreadyRepaired({
        flushingKind: "save-file",
        flushingPayloadJson: JSON.stringify({
          path: "~/a.md", baseHash: H("a"), newHash: H("b"),
        }),
        siblingPayloadJson: JSON.stringify({
          path: "~/a.md", baseHash: H("a"), altBaseHashes: [H("b")],
        }),
      }),
    ).toBe(true);
  });

  test("deleteFile inherits pending save base + alt + landed result", () => {
    const got = deleteFileBaseFromPendingSave(
      JSON.stringify({
        path: "~/a.md", content: "v2", baseHash: H("0"),
        newHash: H("2"), altBaseHashes: [H("1")],
      }),
      H("9"),
    );
    expect(got.baseHash).toBe(H("0"));
    expect(got.altBaseHashes).toContain(H("2"));
    expect(got.altBaseHashes).toContain(H("1"));
    // Recreate save (base ""): snapshot fallback base, alt kept.
    const recreated = deleteFileBaseFromPendingSave(
      JSON.stringify({
        path: "~/a.md", content: "v2", baseHash: "",
        newHash: H("2"), altBaseHashes: [H("1")],
      }),
      H("2"),
    );
    expect(recreated.baseHash).toBe(H("2"));
    expect(recreated.altBaseHashes).toEqual([H("1")]);
    // No queued save: fallback stands alone.
    expect(deleteFileBaseFromPendingSave(null, H("9"))).toEqual({
      baseHash: H("9"),
      altBaseHashes: [],
    });
    expect(deleteFileBaseFromPendingSave("{nope", H("9"))).toEqual({
      baseHash: H("9"),
      altBaseHashes: [],
    });
  });
});

describe("actions.ts wiring (source pins)", () => {
  test("failFlushingWriteOps repairs sibling, recomputes payloadHash, uses production CASE", () => {
    const start = ACTIONS.indexOf("async function failFlushingWriteOps(");
    const block = ACTIONS.slice(
      start,
      ACTIONS.indexOf("async function expireStaleWriteOps(", start),
    );
    expect(block).toContain("mergeFlushingFailureSiblingPayload({");
    expect(block).toContain(
      "const repairedHash = await sha256Hex(merged.payloadJson)",
    );
    expect(block).toContain("payloadHash: repairedHash");
    // Repair/cancel race: ownership re-read + sibling guard in
    // the cancellation statement itself.
    expect(block).toContain("queuedSiblingGuardSql(");
    expect(block).toContain("guardFragments");
    expect(block).toContain('eq(schema.writeQueue.status, "flushing")');
    expect(block).toContain("flushingFailureCaseSql({");
    expect(block).toContain("sql.raw(caseSql.statusSql)");
    expect(block).toContain("sql.raw(caseSql.errorSql)");
    // Sibling repair is kind-scoped and guarded by the exact
    // sibling state read.
    expect(block).toContain('row.kind === "delete-file"');
    expect(block).toContain(
      "eq(schema.writeQueue.payloadHash, sibling.payloadHash)",
    );
  });

  test("every failFlushingWriteOps caller isolates per-row failures", () => {
    // expire sweep + spawn rollback + whole-batch receipt +
    // per-op receipt: all four pass continueOnError.
    expect(
      ACTIONS.split("{ continueOnError: true }").length - 1,
    ).toBeGreaterThanOrEqual(4);
    const spawn = ACTIONS.slice(
      ACTIONS.indexOf("const rollback = await failFlushingWriteOps("),
    );
    expect(spawn.slice(0, 600)).toContain("{ continueOnError: true }");
    const wholeBatch = ACTIONS.slice(
      ACTIONS.indexOf("args.ok === false && args.results.length === 0"),
    );
    expect(wholeBatch.slice(0, 1200)).toContain(
      "{ continueOnError: true }",
    );
    expect(wholeBatch.slice(0, 1600)).toContain("outcome.errors.size");
  });

  test("listWriteQueue stale sweep is best-effort on the read path", () => {
    const start = ACTIONS.indexOf("listWriteQueue: defineAction(");
    const block = ACTIONS.slice(start, start + 2000);
    expect(block).toContain(
      "await expireStaleWriteOps(ctx).catch(() => undefined);",
    );
  });

  test("mirror self-heal: listPendingPushes forces re-enqueue past landed dedupe", () => {
    expect(ACTIONS).toContain(
      "await enqueuePendingMirror(ctx, { forceResync: true });",
    );
    expect(ACTIONS).toContain("!opts.forceMirrorResync &&");
    // Only the claim/self-heal path forces; ordinary mirror
    // enqueues keep the landed dedupe (no wake loop).
    expect(
      ACTIONS.split("forceResync: true").length - 1,
    ).toBe(1);
  });

  // residual/deleteFile 落库转换 behaviour lives in
  // flushingFailureCrossVerdict / buildDeleteFileOp and is
  // exercised directly below — no source pin for it.

  test("listPendingPushes/markPushed auto-flush the mirror when page inactive", () => {
    for (const name of ["listPendingPushes: defineAction(", "markPushed: defineAction("]) {
      const start = ACTIONS.indexOf(name);
      const block = ACTIONS.slice(start, start + 9000);
      const mirrorAt = block.indexOf("enqueuePendingMirror(ctx");
      const flushAt = block.indexOf("maybeAutoFlushWriteQueue(ctx)", mirrorAt);
      expect(mirrorAt).toBeGreaterThan(-1);
      expect(flushAt).toBeGreaterThan(mirrorAt);
    }
  });
});

describe("residual / deleteFile persisted conversions (behaviour)", () => {
  const H = (c: string) => c.repeat(64);
  const stage = (path: string, base: string, after: string) => ({
    path, baseHash: base, afterHash: after,
    items: [{ contextHash: `ctx-${path}`, path, line: 1, text: "x" }],
  });
  const flushingPayloadJson = JSON.stringify({
    version: 2,
    items: [],
    stages: [stage("~/a.md", H("a"), H("b")), stage("~/b.md", H("c"), H("d"))],
  });
  const verdict = (over: Record<string, unknown>) =>
    flushingFailureCrossVerdict({
      crossCancel: true,
      hasSameKeySibling: false,
      flushingKind: "delete-lines",
      flushingPayloadJson,
      crossCoveredPaths: ["~/a.md"],
      error: "落盘超时",
      ...over,
    } as Parameters<typeof flushingFailureCrossVerdict>[0]);

  test("subset covered: residual op failed/retained with the rest", () => {
    const v = verdict({});
    expect(v.mode).toBe("residual");
    if (v.mode !== "residual") throw new Error("unreachable");
    expect(v.status).toBe("failed");
    expect(v.error).toContain("落盘超时");
    expect(v.error).toContain("其中 1 个文件已有更新排队接管");
    const payload = JSON.parse(v.payloadJson) as {
      stages: Array<{ path: string }>;
      items: unknown[];
    };
    expect(payload.stages.map((s) => s.path)).toEqual(["~/b.md"]);
    expect(payload.items).toHaveLength(1);
    expect(v.summary).toContain("涉及 1 个文件");
  });

  test("all covered / same-key sibling / non-delete-lines: cancelled", () => {
    for (const over of [
      { crossCoveredPaths: ["~/a.md", "~/b.md"] },
      { hasSameKeySibling: true },
      { flushingKind: "save-file" },
    ]) {
      const v = verdict(over);
      expect(v.mode).toBe("cancelled");
      if (v.mode !== "cancelled") throw new Error("unreachable");
      expect(v.error).toBe(supersededByQueuedError("落盘超时"));
    }
  });

  test("no cross coverage: plain CASE verdict decides", () => {
    expect(verdict({ crossCancel: false })).toEqual({ mode: "case" });
  });

  test("deleteFile op inherits proven states, omits empty alt key", () => {
    const op = buildDeleteFileOp(
      "~/a.md",
      JSON.stringify({
        path: "~/a.md", content: "v2", baseHash: H("0"),
        newHash: H("2"), altBaseHashes: [H("1")],
      }),
      H("9"),
    );
    expect(op.kind).toBe("delete-file");
    expect(op.dedupeKey).toBe("delete-file:~/a.md");
    expect(op.payload).toEqual({
      path: "~/a.md", baseHash: H("0"), altBaseHashes: [H("2"), H("1")],
    });
    expect(op.summary).toContain("删除文件 ~/a.md");
    const bare = buildDeleteFileOp("~/a.md", null, H("9"));
    expect(bare.payload).toEqual({ path: "~/a.md", baseHash: H("9") });
    expect("altBaseHashes" in bare.payload).toBe(false);
  });
});

describe("long chained repair: cap 4 keeps the newest states", () => {
  const H = (c: string) => c.repeat(64);
  test("seven save links: alt is the newest four, re-repair is a no-op", () => {
    // Each link: flushing save (base H0 after first repair,
    // result Hi) fails, sibling based on Hi is repaired.
    // Stored alt is most-recent first, so after enough links
    // the cap must hold [H7..H4]-style newest states, never
    // the oldest four.
    let flushing: Record<string, unknown> = {
      path: "~/a.md", content: "v1", baseHash: H("0"), newHash: H("1"),
    };
    let repaired: Record<string, unknown> = {};
    for (let i = 1; i <= 7; i++) {
      const merged = mergeFlushingFailureSiblingPayload({
        kind: "save-file",
        flushingPayloadJson: JSON.stringify(flushing),
        siblingPayloadJson: JSON.stringify({
          path: "~/a.md",
          content: `v${i + 1}`,
          baseHash: H(String(i)),
          newHash: H(String(i + 1)),
        }),
      });
      expect(merged).not.toBeNull();
      repaired = JSON.parse(merged!.payloadJson) as Record<string, unknown>;
      expect(repaired.baseHash).toBe(H("0"));
      flushing = repaired;
    }
    // Newest proven states first: H7 (latest result) .. H4.
    expect(repaired.altBaseHashes).toEqual([H("7"), H("6"), H("5"), H("4")]);
    // Already repaired at cap: judging coverage against the
    // uncapped proven set (H1..H7) could never pass and every
    // failure re-repaired (attempts reset) forever. The
    // capped-candidate check makes this a no-op.
    expect(
      mergeFlushingFailureSiblingPayload({
        kind: "save-file",
        flushingPayloadJson: JSON.stringify({
          path: "~/a.md", content: "v7", baseHash: H("0"),
          newHash: H("7"), altBaseHashes: [H("6"), H("5"), H("4"), H("3")],
        }),
        siblingPayloadJson: JSON.stringify(repaired),
      }),
    ).toBeNull();
  });

  test("flushing alt overflow: newest flushing states survive the cap", () => {
    // Flushing alt stored most-recent first [4,3,2,1], result
    // 5: repaired alt is [5,4,3,2]. Reversing the stored list
    // (old code) produced [5,1,2,3], dropping 4 — a state the
    // disk may provably hold.
    const merged = mergeFlushingFailureSiblingPayload({
      kind: "save-file",
      flushingPayloadJson: JSON.stringify({
        path: "~/a.md", content: "v5", baseHash: H("0"),
        newHash: H("5"), altBaseHashes: [H("4"), H("3"), H("2"), H("1")],
      }),
      siblingPayloadJson: JSON.stringify({
        path: "~/a.md", content: "v6", baseHash: H("5"), newHash: H("6"),
      }),
    });
    const payload = JSON.parse(merged!.payloadJson) as Record<string, unknown>;
    expect(payload.altBaseHashes).toEqual([H("5"), H("4"), H("3"), H("2")]);
    // deleteFile inheritance follows the same order/cap.
    const got = deleteFileBaseFromPendingSave(
      JSON.stringify({
        path: "~/a.md", content: "v5", baseHash: H("0"),
        newHash: H("5"), altBaseHashes: [H("4"), H("3"), H("2"), H("1")],
      }),
      H("9"),
    );
    expect(got.altBaseHashes).toEqual([H("5"), H("4"), H("3"), H("2")]);
  });
});

describe("pending-mirror dedupe identity (count+ids, setAt ignored)", () => {
  const payload = (count: number, ids: number[], setAt: string) =>
    JSON.stringify({ count, ids, setAt });
  test("same count/ids with different setAt is the same state", () => {
    expect(
      samePendingMirrorState(
        payload(2, [3, 5], "2026-12-29T01:00:00.000Z"),
        payload(2, [3, 5], "2026-12-29T02:00:00.000Z"),
      ),
    ).toBe(true);
    // Legacy payload without setAt matches the same state too.
    expect(
      samePendingMirrorState(
        JSON.stringify({ count: 0, ids: [] }),
        payload(0, [], "2026-12-29T02:00:00.000Z"),
      ),
    ).toBe(true);
  });
  test("different ids or count is a different state", () => {
    expect(
      samePendingMirrorState(
        payload(1, [3], "2026-12-29T01:00:00.000Z"),
        payload(1, [4], "2026-12-29T01:00:00.000Z"),
      ),
    ).toBe(false);
    expect(
      samePendingMirrorState(
        payload(1, [3], "2026-12-29T01:00:00.000Z"),
        payload(2, [3, 4], "2026-12-29T01:00:00.000Z"),
      ),
    ).toBe(false);
    // Id order is part of the state (queue order matters).
    expect(
      samePendingMirrorState(
        payload(2, [3, 5], "2026-12-29T01:00:00.000Z"),
        payload(2, [5, 3], "2026-12-29T01:00:00.000Z"),
      ),
    ).toBe(false);
  });
  test("malformed payloads never prove same-state", () => {
    expect(pendingMirrorStateKey("{nope")).toBeNull();
    expect(pendingMirrorStateKey(JSON.stringify({ count: 2, ids: [3] }))).toBeNull();
    expect(pendingMirrorStateKey(JSON.stringify({ count: 1, ids: ["3"] }))).toBeNull();
    expect(pendingMirrorStateKey(JSON.stringify({ ids: [] }))).toBeNull();
    expect(
      samePendingMirrorState("{nope", payload(0, [], "2026-12-29T01:00:00.000Z")),
    ).toBe(false);
  });
});
