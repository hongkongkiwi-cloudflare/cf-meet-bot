ALTER TABLE calendar_events ADD COLUMN attendees_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE calendar_events ADD COLUMN organizer_email TEXT;
ALTER TABLE calendar_events ADD COLUMN connection_version TEXT;
ALTER TABLE calendar_events ADD COLUMN capture_enabled INTEGER NOT NULL DEFAULT 0 CHECK (capture_enabled IN (0, 1));
ALTER TABLE calendar_events ADD COLUMN capture_revision INTEGER NOT NULL DEFAULT 0;

CREATE TABLE capture_policies (
  organization_id TEXT PRIMARY KEY REFERENCES organizations(id),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  bot_email TEXT NOT NULL DEFAULT '',
  consent_acknowledged INTEGER NOT NULL DEFAULT 0 CHECK (consent_acknowledged IN (0, 1)),
  revision INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE capture_schedules (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  meeting_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  policy_revision INTEGER NOT NULL,
  connection_version TEXT NOT NULL,
  event_start TEXT NOT NULL,
  meet_url TEXT NOT NULL,
  due_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'dispatched', 'awaiting_admission', 'cancelled', 'invalidated', 'failed', 'unknown', 'completed')),
  run_id TEXT UNIQUE,
  generation INTEGER NOT NULL CHECK (generation > 0),
  created_at INTEGER NOT NULL,
  dispatched_at INTEGER,
  UNIQUE (organization_id, meeting_id, revision)
);
CREATE INDEX capture_schedules_due ON capture_schedules(due_at) WHERE status = 'queued';
CREATE TABLE capture_run_bindings (
  run_id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  meeting_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  schedule_id TEXT NOT NULL UNIQUE REFERENCES capture_schedules(id),
  UNIQUE (organization_id, meeting_id, generation)
);

CREATE TABLE capture_attempts_next (
  run_id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  meeting_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  token_hash TEXT NOT NULL CHECK (length(token_hash) = 64),
  expires_at INTEGER NOT NULL,
  max_bytes INTEGER NOT NULL CHECK (max_bytes = 20971520),
  current INTEGER NOT NULL DEFAULT 1 CHECK (current IN (0, 1)),
  tombstoned INTEGER NOT NULL DEFAULT 0 CHECK (tombstoned IN (0, 1)),
  checksum TEXT CHECK (checksum IS NULL OR length(checksum) = 64),
  claim_id TEXT,
  claim_until INTEGER,
  accepted INTEGER NOT NULL DEFAULT 0 CHECK (accepted IN (0, 1)),
  schedule_id TEXT REFERENCES capture_schedules(id),
  CHECK ((claim_id IS NULL) = (claim_until IS NULL)),
  CHECK (accepted = 0 OR checksum IS NOT NULL),
  UNIQUE (organization_id, meeting_id, generation)
);
INSERT INTO capture_attempts_next SELECT *, NULL FROM capture_attempts;
CREATE TABLE processing_outbox_next (
  run_id TEXT PRIMARY KEY REFERENCES capture_attempts_next(run_id),
  organization_id TEXT NOT NULL,
  meeting_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  sent_at INTEGER,
  UNIQUE (organization_id, meeting_id, generation)
);
INSERT INTO processing_outbox_next SELECT * FROM processing_outbox;
DROP TABLE processing_outbox;
DROP TABLE capture_attempts;
ALTER TABLE capture_attempts_next RENAME TO capture_attempts;
ALTER TABLE processing_outbox_next RENAME TO processing_outbox;
CREATE INDEX processing_outbox_pending ON processing_outbox(created_at) WHERE sent_at IS NULL;
