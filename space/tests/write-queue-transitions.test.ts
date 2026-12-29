// Write-queue flushing-failure transition + pending-mirror
// identity tests.
//
// The partial unique index allows ONE pending/failed row per
// dedupeKey, so a flushing op that fails while a newer payload
// is queued behind it cannot become "failed" — that UPDATE used
// to throw a unique-index conflict out of expire/summary/flush/
// receipt paths. The shared transition (failFlushingWriteOps in
// actions.ts) computes the verdict inside the single UPDATE via
// a CASE over QUEUED_SIBLING_EXISTS_SQL; here the decision
// function is exercised directly and the exact SQL fragment is
// executed against in-memory SQLite with the real index, so the
// cancelled-instead-of-conflict behaviour is proven, not pinned.
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  QUEUED_SIBLING_EXISTS_SQL,
  WRITE_OP_SUPERSEDED_BY_QUEUED_ERROR,
  flushingFailureTransition,
  pendingMirrorStateKey,
  pickWriteQueueLastError,
  samePendingMirrorState,
} from "../server/src/serverLogic.ts";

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

describe("CASE EXISTS transition against the real unique index", () => {
  // The exact statement shape failFlushingWriteOps issues (one
  // UPDATE, verdict in-statement, returning the landed status).
  const transition = (db: Database, id: number, readonly = 0) =>
    db
      .query(
        `UPDATE write_queue SET
           status = case when ${readonly} = 1 then 'cancelled'
                         when ${QUEUED_SIBLING_EXISTS_SQL} then 'cancelled'
                         else 'failed' end,
           error = case when ${readonly} = 1 then 'readonly refusal'
                        when ${QUEUED_SIBLING_EXISTS_SQL}
                          then '${WRITE_OP_SUPERSEDED_BY_QUEUED_ERROR}'
                        else 'boom' end
         WHERE id = ${id} AND status = 'flushing'
         RETURNING id, status, error`,
      )
      .all() as Array<{ id: number; status: string; error: string }>;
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
    // CASE verdict cancels the old payload and the queued newer
    // payload stands.
    expect(transition(db, 1)).toEqual([
      { id: 1, status: "cancelled", error: WRITE_OP_SUPERSEDED_BY_QUEUED_ERROR },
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
    // plain failed-retained.
    expect(transition(db, 3)).toEqual([
      { id: 3, status: "failed", error: "boom" },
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

  test("readonly verdict wins over the sibling probe", () => {
    const db = makeDb();
    db.run("INSERT INTO write_queue VALUES (1, 'k', 'flushing', '')");
    db.run("INSERT INTO write_queue VALUES (2, 'k', 'pending', '')");
    expect(transition(db, 1, 1)).toEqual([
      { id: 1, status: "cancelled", error: "readonly refusal" },
    ]);
    db.close();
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
