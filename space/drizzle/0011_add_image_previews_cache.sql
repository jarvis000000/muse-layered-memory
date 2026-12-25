CREATE TABLE image_previews (
  path TEXT PRIMARY KEY,
  blob_key TEXT NOT NULL DEFAULT '',
  mime_type TEXT NOT NULL DEFAULT '',
  size_bytes INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  error TEXT NOT NULL DEFAULT '',
  token TEXT NOT NULL DEFAULT '',
  requested_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
