ALTER TABLE guide_capture_checkpoints ADD COLUMN recording_purpose text NOT NULL DEFAULT 'guide';
--> statement-breakpoint
ALTER TABLE guide_capture_checkpoints ADD COLUMN finished integer NOT NULL DEFAULT 0;
--> statement-breakpoint
-- Legacy Skill Composer creates private pending drafts with this UUID name.
UPDATE guide_capture_checkpoints SET recording_purpose = 'skill_demonstration', checkpoint = json_remove(checkpoint, '$.workflow')
WHERE experience_id IN (SELECT id FROM experiences WHERE kind = 'guide' AND builder_mode = 'onsite' AND name GLOB 'Skill recording [0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]');
