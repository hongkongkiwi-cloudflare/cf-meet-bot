ALTER TABLE oauth_states RENAME TO oauth_states_before_rsvp;
CREATE TABLE oauth_states (
  state_hash TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('google', 'linear', 'google_drive', 'slack')),
  purpose TEXT NOT NULL CHECK (purpose IN ('signin', 'calendar', 'calendar_rsvp', 'linear', 'drive', 'slack')),
  session_hash TEXT,
  organization_id TEXT,
  verifier TEXT NOT NULL,
  nonce TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
INSERT INTO oauth_states SELECT * FROM oauth_states_before_rsvp;
DROP TABLE oauth_states_before_rsvp;

ALTER TABLE calendar_events ADD COLUMN etag TEXT;
ALTER TABLE calendar_events ADD COLUMN recurring_event_id TEXT;
ALTER TABLE calendar_events ADD COLUMN original_start_time TEXT;
ALTER TABLE calendar_events ADD COLUMN occurrence_key TEXT;
ALTER TABLE calendar_events ADD COLUMN lifecycle_status TEXT;
ALTER TABLE calendar_events ADD COLUMN rescheduled INTEGER NOT NULL DEFAULT 0 CHECK (rescheduled IN (0, 1));

CREATE UNIQUE INDEX calendar_events_occurrence ON calendar_events(organization_id, occurrence_key) WHERE occurrence_key IS NOT NULL;
CREATE TABLE calendar_event_aliases (
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  google_event_id TEXT NOT NULL,
  meeting_id TEXT NOT NULL,
  PRIMARY KEY (organization_id, google_event_id)
);
INSERT INTO calendar_event_aliases SELECT organization_id, google_event_id, id FROM calendar_events;

CREATE TABLE rsvp_settings (
  organization_id TEXT PRIMARY KEY REFERENCES organizations(id),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  version TEXT NOT NULL,
  owner_user_id TEXT NOT NULL REFERENCES users(id),
  last_sync_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE TABLE rsvp_operations (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  google_event_id TEXT NOT NULL,
  etag TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  connection_version TEXT NOT NULL,
  self_response TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'skipped', 'reconnect', 'unknown', 'failed')),
  claim_until INTEGER NOT NULL,
  dispatched_at INTEGER,
  retryable INTEGER NOT NULL DEFAULT 0 CHECK (retryable IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (organization_id, google_event_id, etag, policy_version, connection_version)
);
CREATE UNIQUE INDEX rsvp_operations_inflight ON rsvp_operations(organization_id, google_event_id)
  WHERE status IN ('pending', 'unknown');
CREATE INDEX rsvp_operations_updated ON rsvp_operations(organization_id, updated_at);
