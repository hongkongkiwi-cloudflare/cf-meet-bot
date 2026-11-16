CREATE TABLE processing_failures (
  organization_id TEXT NOT NULL,
  meeting_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  code TEXT NOT NULL CHECK (code = 'processing_exhausted'),
  attempts INTEGER NOT NULL CHECK (attempts >= 5),
  recorded_at INTEGER NOT NULL,
  PRIMARY KEY (organization_id, meeting_id, generation)
);
