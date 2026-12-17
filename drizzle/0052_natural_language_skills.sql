CREATE TABLE `agent_skills_new` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`site_id` text NOT NULL,
	`guide_id` text,
	`workflow` text,
	`workflow_draft` text,
	`draft_revision` text,
	`entry_path` text,
	`guide_version_id` text,
	`revision` text NOT NULL,
	`metadata` text NOT NULL,
	`content_hash` text NOT NULL,
	`enabled` integer NOT NULL,
	`index_state` text NOT NULL CHECK(index_state IN ('pending', 'ready', 'failed')),
	`embedding_key` text,
	`embedding` text,
	`lease_until` integer,
	`lease_id` text,
	`index_tokens` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`site_id`) REFERENCES `sites`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`guide_id`) REFERENCES `experiences`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`guide_version_id`) REFERENCES `experience_versions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO agent_skills_new (
  id, org_id, site_id, guide_id, entry_path, guide_version_id, revision, metadata,
  content_hash, enabled, index_state, embedding_key, embedding, lease_until,
  lease_id, index_tokens, created_at, updated_at
)
SELECT id, org_id, site_id, guide_id, entry_path, guide_version_id, revision, metadata,
  content_hash, enabled, index_state, embedding_key, embedding, lease_until,
  lease_id, index_tokens, created_at, updated_at
FROM agent_skills;
--> statement-breakpoint
DROP TABLE agent_skills;
--> statement-breakpoint
ALTER TABLE agent_skills_new RENAME TO agent_skills;
--> statement-breakpoint
CREATE UNIQUE INDEX agent_skills_guide_idx ON agent_skills(guide_id);
--> statement-breakpoint
CREATE INDEX agent_skills_site_idx ON agent_skills(org_id, site_id, enabled);
--> statement-breakpoint
CREATE INDEX agent_skills_pending_idx ON agent_skills(index_state, lease_until);
