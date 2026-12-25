CREATE TABLE memory_snapshot (
  id INTEGER PRIMARY KEY,
  state_json TEXT NOT NULL DEFAULT '',
  captured_at TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);
