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
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readonlyWriteError } from "../server/src/pathPolicy.ts";
import {
  WRITE_OP_FLUSH_TIMEOUT_ERROR,
  WRITE_OP_SUPERSEDED_BY_QUEUED_ERROR,
  flushingFailureCaseSql,
  flushingFailureTransition,
  mergeFlushingFailureSiblingPayload,
  pendingMirrorStateKey,
  pickWriteQueueLastError,
  queuedSiblingGuardSql,
  samePendingMirrorState,
  supersededByQueuedError,
} from "../server/src/serverLogic.ts";

const ACTIONS = readFileSync(
  join(import.meta.dir, "../server/src/actions.ts"),
  "utf8",
);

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
    expect(block).toContain("queuedSiblingGuardSql(guardSibling)");
    expect(block).toContain('eq(schema.writeQueue.status, "flushing")');
    expect(block).toContain("flushingFailureCaseSql({");
    expect(block).toContain("sql.raw(caseSql.statusSql)");
    expect(block).toContain("sql.raw(caseSql.errorSql)");
    // Sibling repair is kind-scoped and guarded by the exact
    // sibling state read.
    expect(block).toContain(
      'row.kind === "save-file" || row.kind === "delete-lines"',
    );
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
