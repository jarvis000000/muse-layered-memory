DROP TABLE IF EXISTS entry_details;
--> statement-breakpoint
DROP TABLE IF EXISTS entries;
--> statement-breakpoint
CREATE TABLE task_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  input TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'running',
  summary TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);
--> statement-breakpoint
CREATE TABLE hook_desired (
  hook_id TEXT PRIMARY KEY,
  desired_enabled INTEGER NOT NULL,
  requested_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE meta (
  id INTEGER PRIMARY KEY,
  snapshot TEXT NOT NULL DEFAULT '',
  refreshed_at TEXT NOT NULL DEFAULT ''
);
