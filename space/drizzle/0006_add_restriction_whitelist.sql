CREATE TABLE restriction_whitelist (
  hash TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  line_no INTEGER NOT NULL DEFAULT 0,
  snippet TEXT NOT NULL DEFAULT '',
  added_at INTEGER NOT NULL
);
