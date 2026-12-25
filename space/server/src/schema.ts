import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

/** One wake-Muse run started from the page; the agent writes its result back. */
export const taskRuns = sqliteTable("task_runs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind").notNull(),
  /** Conversation session this turn belongs to; one session = one history
      entry, however many sends it contains. Legacy rows were backfilled
      as single-turn sessions ('legacy-<id>') by migration 0005. */
  sessionId: text("session_id").notNull().default(""),
  input: text("input").notNull().default(""),
  status: text("status", { enum: ["running", "done", "failed"] })
    .notNull()
    .default("running"),
  summary: text("summary").notNull().default(""),
  /** User checked 「结论推送到主聊天」 for this turn: the spawned agent
      pushes the conclusion + numbered decisions to the main chat and
      still writes the full reply back here. Kept per turn so restoring
      a session restores its checkbox state from the last turn. */
  pushToMain: integer("push_to_main").notNull().default(0),
  /** Push receipt written back via saveTaskResult: 1 only when the agent
      confirms chat.send_message to the main chat actually succeeded.
      pushToMain=1 with pushedToMain=0 after finishing means the push was
      missed or failed — the UI warns and offers 补推. Legacy checked runs
      default to 0 (no receipt ever existed), which is the honest state. */
  pushedToMain: integer("pushed_to_main").notNull().default(0),
  pushedAt: integer("pushed_at", { mode: "timestamp_ms" }),
  /** Why the push did not happen (agent-reported, or missing receipt). */
  pushError: text("push_error").notNull().default(""),
  /** For kind='repush' turns: the original run whose conclusion is being
      re-pushed; its receipt is updated when the repush writes back. */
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

/** Daily-refresh snapshot (counts + hook last scans) as a labeled fallback. */
export const meta = sqliteTable("meta", {
  id: integer("id").primaryKey(),
  snapshot: text("snapshot").notNull().default(""),
  refreshedAt: text("refreshed_at").notNull().default(""),
});
