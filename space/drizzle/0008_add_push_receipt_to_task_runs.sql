ALTER TABLE task_runs ADD COLUMN pushed_to_main INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE task_runs ADD COLUMN pushed_at INTEGER;
--> statement-breakpoint
ALTER TABLE task_runs ADD COLUMN push_error TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE task_runs ADD COLUMN repush_of_run_id INTEGER;
