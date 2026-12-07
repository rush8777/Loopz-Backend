ALTER TABLE site_experience_templates ADD COLUMN default_component TEXT;
--> statement-breakpoint
CREATE UNIQUE INDEX site_experience_templates_default_idx ON site_experience_templates(site_id, default_component);
