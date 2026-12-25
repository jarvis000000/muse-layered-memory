CREATE TABLE restriction_scan_cache (
  path TEXT PRIMARY KEY,
  content_hash TEXT NOT NULL DEFAULT '',
  hits_json TEXT NOT NULL DEFAULT '[]',
  scanned_at INTEGER NOT NULL DEFAULT 0
);
