CREATE TABLE interface_embeddings (
  fingerprint TEXT PRIMARY KEY NOT NULL,
  page_id TEXT NOT NULL REFERENCES interface_pages(id) ON DELETE CASCADE,
  vector TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX interface_embeddings_page_idx ON interface_embeddings(page_id, created_at);
