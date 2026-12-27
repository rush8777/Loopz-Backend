-- Stable keys are independent of SQLite rowid changes (e.g. VACUUM).
CREATE TABLE knowledge_search_keys (
  id INTEGER PRIMARY KEY,
  chunk_id TEXT NOT NULL UNIQUE REFERENCES knowledge_chunks(id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE VIRTUAL TABLE knowledge_chunk_fts USING fts5(
  title, heading, content, semantics, tokenize='porter unicode61 remove_diacritics 2'
);
--> statement-breakpoint
INSERT INTO knowledge_search_keys(chunk_id) SELECT id FROM knowledge_chunks;
--> statement-breakpoint
INSERT INTO knowledge_chunk_fts(rowid,title,heading,content,semantics)
SELECT k.id,d.title,c.heading,c.content,c.action_semantics
FROM knowledge_search_keys k JOIN knowledge_chunks c ON c.id=k.chunk_id
JOIN knowledge_documents d ON d.id=c.document_id;
--> statement-breakpoint
CREATE TRIGGER knowledge_search_insert AFTER INSERT ON knowledge_chunks BEGIN
  INSERT INTO knowledge_search_keys(chunk_id) VALUES(new.id);
  INSERT INTO knowledge_chunk_fts(rowid,title,heading,content,semantics)
  SELECT k.id,d.title,new.heading,new.content,new.action_semantics
  FROM knowledge_search_keys k JOIN knowledge_documents d ON d.id=new.document_id WHERE k.chunk_id=new.id;
END;
--> statement-breakpoint
CREATE TRIGGER knowledge_search_delete BEFORE DELETE ON knowledge_chunks BEGIN
  DELETE FROM knowledge_chunk_fts WHERE rowid=(SELECT id FROM knowledge_search_keys WHERE chunk_id=old.id);
  DELETE FROM knowledge_search_keys WHERE chunk_id=old.id;
END;
--> statement-breakpoint
CREATE TRIGGER knowledge_search_update AFTER UPDATE OF heading,content,action_semantics,document_id ON knowledge_chunks BEGIN
  DELETE FROM knowledge_chunk_fts WHERE rowid=(SELECT id FROM knowledge_search_keys WHERE chunk_id=old.id);
  INSERT INTO knowledge_chunk_fts(rowid,title,heading,content,semantics)
  SELECT k.id,d.title,new.heading,new.content,new.action_semantics
  FROM knowledge_search_keys k JOIN knowledge_documents d ON d.id=new.document_id WHERE k.chunk_id=new.id;
END;
--> statement-breakpoint
CREATE TRIGGER knowledge_search_title AFTER UPDATE OF title ON knowledge_documents BEGIN
  DELETE FROM knowledge_chunk_fts WHERE rowid IN (
    SELECT k.id FROM knowledge_search_keys k JOIN knowledge_chunks c ON c.id=k.chunk_id WHERE c.document_id=new.id
  );
  INSERT INTO knowledge_chunk_fts(rowid,title,heading,content,semantics)
  SELECT k.id,new.title,c.heading,c.content,c.action_semantics
  FROM knowledge_search_keys k JOIN knowledge_chunks c ON c.id=k.chunk_id WHERE c.document_id=new.id;
END;
