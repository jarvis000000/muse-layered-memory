import { integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";

/** One wake-Muse run started from the page; the agent writes its result back. */
export const taskRuns = sqliteTable("task_runs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind").notNull(),
  /** Conversation session this turn belongs to; one session = one history
      entry, however many sends it contains. Legacy rows were backfilled
      as single-turn sessions ('legacy-<id>') by migration 0005. */
  sessionId: text("session_id").notNull().default(""),
  input: text("input").notNull().default(""),
  // cancelled = owner pressed 停止 (or the session was stopped); the
  // column is plain TEXT, so no migration is needed for the new value.
  // Late saveTaskResult write-backs for cancelled/timed-out runs are
  // rejected (only running runs accept results).
  status: text("status", { enum: ["running", "done", "failed", "cancelled"] })
    .notNull()
    .default("running"),
  summary: text("summary").notNull().default(""),
  /** User checked 「结论推送到主聊天」 for this turn: on finish the
      server queues the conclusion in pending_pushes and the main agent
      (the channel that can actually send) pushes it to the main chat.
      Kept per turn so restoring a session restores its checkbox state
      from the last turn. */
  pushToMain: integer("push_to_main").notNull().default(0),
  /** Push receipt: 1 only after the main agent pushed the queued
      conclusion to the main chat and confirmed via markPushed.
      pushToMain=1 with pushedToMain=0 after finishing means the push is
      still queued (pending_pushes) or failed — the UI shows that state
      honestly; the user never retries manually. */
  pushedToMain: integer("pushed_to_main").notNull().default(0),
  pushedAt: integer("pushed_at", { mode: "timestamp_ms" }),
  /** Why the last main-agent push attempt failed (markPushed error). */
  pushError: text("push_error").notNull().default(""),
  /** Legacy kind='repush' turns (pre-queue auto-repush): the original
      run whose conclusion they tried to re-push. No new repush turns
      are created; the queue replaced that mechanism. */
  repushOfRunId: integer("repush_of_run_id"),
  /** Unguessable per-run callback token; only the spawned agent sees it. */
  token: text("token").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
});

/** Desired hook on/off recorded on the page until Muse applies it for real. */
export const hookDesired = sqliteTable("hook_desired", {
  hookId: text("hook_id").primaryKey(),
  desiredEnabled: integer("desired_enabled").notNull(),
  requestedAt: integer("requested_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/**
 * Full memory state pushed by Muse (file list + contents + hook records).
 * The space runtime cannot read the owner's home files directly, so this
 * snapshot is the page's data source whenever the live read comes back empty.
 */
export const memorySnapshot = sqliteTable("memory_snapshot", {
  id: integer("id").primaryKey(),
  stateJson: text("state_json").notNull().default(""),
  capturedAt: text("captured_at").notNull().default(""),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/**
 * Restriction-phrasing whitelist: lines the owner explicitly confirmed to
 * keep during a 扫描限制文案 scan. Keyed by a content hash of
 * path + normalized line text, so the same line in the same file is
 * excluded from later scans until the owner removes it here. Nothing is
 * whitelisted automatically — in particular an authorization marker in
 * the line itself never counts as confirmation.
 */
export const restrictionWhitelist = sqliteTable("restriction_whitelist", {
  hash: text("hash").primaryKey(),
  path: text("path").notNull(),
  lineNo: integer("line_no").notNull().default(0),
  snippet: text("snippet").notNull().default(""),
  addedAt: integer("added_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/**
 * Pending main-chat push queue. The spawned wake-task environment has no
 * chat.send_message tool (only chat.list / chat.read_messages), so a task
 * can never push its own conclusion — instructing it to do so failed
 * every time, auto-repush included. Instead, when a push-checked run
 * finishes, the server queues its conclusion here (pushText = composed
 * 摘要 + 待决编号询问 + sessionId, summary = full structured reply) and
 * the main agent — the one with a real send channel — claims entries via
 * listPendingPushes, pushes them to the main chat, and writes the receipt
 * back via markPushed. status: pending (queued) / pushed / failed (last
 * attempt failed; stays claimable so the next main-agent check retries).
 * One row per run (run_id unique): re-queueing never duplicates a push.
 */
export const pendingPushes = sqliteTable("pending_pushes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  runId: integer("run_id").notNull().unique(),
  sessionId: text("session_id").notNull().default(""),
  kind: text("kind").notNull().default(""),
  title: text("title").notNull().default(""),
  pushText: text("push_text").notNull().default(""),
  summary: text("summary").notNull().default(""),
  // "claimed" = a main agent claimed the entry via
  // listPendingPushes and is pushing it now; the claim expires
  // (updatedAt + TTL) so a dead claimer never wedges the queue.
  status: text("status", { enum: ["pending", "pushed", "failed", "claimed"] })
    .notNull()
    .default("pending"),
  attempts: integer("attempts").notNull().default(0),
  error: text("error").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  pushedAt: integer("pushed_at", { mode: "timestamp_ms" }),
});

/** Daily-refresh snapshot (counts + hook last scans) as a labeled fallback. */
export const meta = sqliteTable("meta", {
  id: integer("id").primaryKey(),
  snapshot: text("snapshot").notNull().default(""),
  refreshedAt: text("refreshed_at").notNull().default(""),
});

/**
 * Restriction-scan index cache: per-file hits keyed by content hash.
 * A file whose hash is unchanged since the last scan reuses its cached
 * hits instead of a full line-by-line regex rescan (whitelist filtering
 * is applied after, so whitelist changes never stale the cache).
 */
export const restrictionScanCache = sqliteTable("restriction_scan_cache", {
  path: text("path").primaryKey(),
  contentHash: text("content_hash").notNull().default(""),
  hitsJson: text("hits_json").notNull().default("[]"),
  scannedAt: integer("scanned_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/**
 * Cache for path-referenced owner images (~/workspace/your_files/xxx.jpg).
 * The space runtime cannot read the owner's home files directly — the
 * privileged handler runs in an isolated sandbox whose filesystem does
 * not contain the real home (live privileged read returns empty), so a
 * direct fs read of the image always fails in production even though it
 * works in builder sandbox tests. The bytes therefore arrive through
 * the same channel as the memory snapshot: the owner's Muse agent is
 * woken once per image, reads the real file on the host and pushes it
 * back via saveImagePreview (token-gated); bytes live in ctx.blobs,
 * only the blob key is stored here. Later previews serve from cache
 * with zero AI; 「重新读取」 forces a fresh fetch.
 */
export const imagePreviews = sqliteTable("image_previews", {
  /** Canonical ~/… path of the referenced image. */
  path: text("path").primaryKey(),
  blobKey: text("blob_key").notNull().default(""),
  mimeType: text("mime_type").notNull().default(""),
  sizeBytes: integer("size_bytes").notNull().default(0),
  status: text("status", { enum: ["pending", "ready", "failed"] })
    .notNull()
    .default("pending"),
  error: text("error").notNull().default(""),
  /** Unguessable per-fetch callback token; only the spawned agent sees
      it. Cleared once the bytes land so a replay cannot overwrite. */
  token: text("token").notNull().default(""),
  requestedAt: integer("requested_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/**
 * Write queue for every operation that must land in the owner's real
 * home (whitelist JSON, pending-push mirror, file save/delete,
 * restriction-line delete, hook toggle, backup delete). The space
 * runtime's privileged filesystem is an isolated sandbox, not the
 * owner's home, so direct privileged writes silently landed in the
 * sandbox ( root cause). Operations now update the space
 * snapshot/DB optimistically (UI hot-updates in place, never
 * reloads) and enqueue here; when the owner leaves the space / the
 * page hides, ONE batched wake applies the whole queue to the real
 * home and receipts each op via saveWriteQueueResult. Failed ops
 * stay queued for retry; same dedupe_key pending ops merge/replace
 * (latest whitelist/mirror/hook state, latest save per file).
 */
export const writeQueue = sqliteTable("write_queue", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind", {
    enum: [
      "whitelist-sync",
      "pending-mirror",
      "save-file",
      "delete-file",
      "delete-lines",
      "hook-toggle",
      "delete-backups",
      "evidence-card-setting",
      "praise-memory-setting",
      "inventory-scope-setting",
    ],
  }).notNull(),
  dedupeKey: text("dedupe_key").notNull().default(""),
  payloadJson: text("payload_json").notNull().default("{}"),
  payloadHash: text("payload_hash").notNull().default(""),
  summary: text("summary").notNull().default(""),
  // "cancelled" is terminal: readonly script/tool ops found in the
  // queue are cancelled (never dispatched, never retried) instead of
  // being written back over the deployed scripts.
  status: text("status", {
    enum: ["pending", "flushing", "done", "failed", "cancelled"],
  })
    .notNull()
    .default("pending"),
  batchId: text("batch_id").notNull().default(""),
  /** Unguessable per-batch callback token; only the flushed agent sees it. */
  token: text("token").notNull().default(""),
  attempts: integer("attempts").notNull().default(0),
  error: text("error").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  appliedAt: integer("applied_at", { mode: "timestamp_ms" }),
}, (table) => [
  // One ACTIVE (pending/failed) op per dedupeKey, enforced by the
  // DB — the enqueue read-then-insert/replace race could otherwise
  // leave two pending rows for one key (double landing, stale
  // payload winning). Flushing + one queued behind it stays legal,
  // as do done/cancelled history rows. actions.ts also creates
  // this index at runtime (ensureWriteQueueDedupeIndex) so existing
  // deployments without a new migration get the constraint too.
  uniqueIndex("write_queue_active_dedupe_key")
    .on(table.dedupeKey)
    .where(sql`${table.status} IN ('pending', 'failed')`),
]);

/**
 * Small key/value state: last page heartbeat (decides whether an
 * enqueue may auto-flush because nobody is in the space) and the
 * external snapshot version counter (bumped only when an agent /
 * script import stores a new snapshot, so the open page can hot-merge
 * AI edits in place without mistaking its own optimistic edits for
 * external changes).
 */
export const appState = sqliteTable("app_state", {
  key: text("key").primaryKey(),
  value: text("value").notNull().default(""),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});
