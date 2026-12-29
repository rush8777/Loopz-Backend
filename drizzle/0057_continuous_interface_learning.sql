ALTER TABLE interface_scan_sessions ADD COLUMN continuous INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE interface_scan_sessions ADD COLUMN parent_hash TEXT;
--> statement-breakpoint
CREATE INDEX interface_scan_parent ON interface_scan_sessions(parent_hash);
