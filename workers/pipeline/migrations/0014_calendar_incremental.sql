CREATE TABLE calendar_sync_state (
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  calendar_id TEXT NOT NULL CHECK (calendar_id = 'primary'),
  connection_version TEXT NOT NULL,
  sync_token TEXT,
  last_attempt_at INTEGER,
  claim_id TEXT,
  claim_until INTEGER,
  PRIMARY KEY (organization_id, calendar_id),
  CHECK ((claim_id IS NULL) = (claim_until IS NULL))
);
