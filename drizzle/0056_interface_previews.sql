CREATE TABLE interface_previews (
  page_id TEXT PRIMARY KEY NOT NULL REFERENCES interface_pages(id) ON DELETE CASCADE,
  image TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
