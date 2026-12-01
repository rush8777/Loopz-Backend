CREATE TABLE interface_pages (
  id text PRIMARY KEY NOT NULL,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  site_id text NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  name text NOT NULL,
  launch_url text NOT NULL,
  route text NOT NULL,
  draft text NOT NULL,
  active text,
  revision text,
  version integer NOT NULL DEFAULT 1,
  enabled integer NOT NULL DEFAULT 1,
  archived integer NOT NULL DEFAULT 0,
  last_scanned_at integer,
  updated_at integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX interface_pages_route ON interface_pages(site_id, route);
--> statement-breakpoint
CREATE TABLE interface_scan_sessions (
  token_hash text PRIMARY KEY NOT NULL,
  page_id text NOT NULL REFERENCES interface_pages(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  origin text NOT NULL,
  expires_at integer NOT NULL,
  exchanged integer NOT NULL DEFAULT 0
);
--> statement-breakpoint
ALTER TABLE geo_agent_conversations ADD COLUMN screen_access text;
