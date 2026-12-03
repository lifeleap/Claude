DROP TABLE IF EXISTS entries;
--> statement-breakpoint
CREATE TABLE cards (
  id TEXT PRIMARY KEY,
  source TEXT,
  source_id TEXT,
  created_at INTEGER NOT NULL,
  payload TEXT NOT NULL
);
--> statement-breakpoint
CREATE INDEX cards_source_idx ON cards (source, source_id);
