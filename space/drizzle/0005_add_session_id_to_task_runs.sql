ALTER TABLE task_runs ADD COLUMN session_id TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
UPDATE task_runs SET session_id = 'legacy-' || id WHERE session_id = '';
--> statement-breakpoint
CREATE INDEX idx_task_runs_session_id ON task_runs (session_id);
