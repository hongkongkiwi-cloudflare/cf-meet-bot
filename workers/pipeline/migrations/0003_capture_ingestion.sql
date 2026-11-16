CREATE TABLE capture_attempts (
  run_id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  meeting_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation = 1),
  token_hash TEXT NOT NULL CHECK (length(token_hash) = 64),
  expires_at INTEGER NOT NULL,
  max_bytes INTEGER NOT NULL CHECK (max_bytes = 20971520),
  current INTEGER NOT NULL DEFAULT 1 CHECK (current IN (0, 1)),
  tombstoned INTEGER NOT NULL DEFAULT 0 CHECK (tombstoned IN (0, 1)),
  checksum TEXT CHECK (checksum IS NULL OR length(checksum) = 64),
  claim_id TEXT,
  claim_until INTEGER,
  accepted INTEGER NOT NULL DEFAULT 0 CHECK (accepted IN (0, 1)),
  CHECK (meeting_id = run_id),
  CHECK ((claim_id IS NULL) = (claim_until IS NULL)),
  CHECK (accepted = 0 OR checksum IS NOT NULL),
  UNIQUE (organization_id, meeting_id, generation)
);
CREATE TABLE processing_outbox (
  run_id TEXT PRIMARY KEY REFERENCES capture_attempts(run_id),
  organization_id TEXT NOT NULL,
  meeting_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  sent_at INTEGER,
  UNIQUE (organization_id, meeting_id, generation)
);
CREATE INDEX processing_outbox_pending ON processing_outbox(created_at) WHERE sent_at IS NULL;
