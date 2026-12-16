CREATE TABLE usage_operations_next (
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  operation_id TEXT NOT NULL,
  actor_user_id TEXT REFERENCES users(id),
  month TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('capture_seconds', 'transcription_seconds', 'summary_requests', 'assistant_requests')),
  units INTEGER NOT NULL CHECK (units > 0),
  status TEXT NOT NULL CHECK (status IN ('reserved', 'succeeded', 'unknown', 'released')),
  PRIMARY KEY (organization_id, operation_id)
);
INSERT INTO usage_operations_next (organization_id, operation_id, actor_user_id, month, kind, units, status)
SELECT organization_id, operation_id, actor_user_id, month, kind, units, status FROM usage_operations;
DROP TABLE usage_operations;
ALTER TABLE usage_operations_next RENAME TO usage_operations;
CREATE INDEX usage_operations_month ON usage_operations(organization_id, month, kind, status);

CREATE TABLE audit_events_next (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  meeting_id TEXT,
  action TEXT NOT NULL CHECK (action IN ('capture_scheduled', 'capture_cancelled', 'meeting_deleted', 'settings_changed', 'tool_approved', 'processing_retried', 'notes_revised', 'usage_limits_changed')),
  created_at INTEGER NOT NULL
);
INSERT INTO audit_events_next (id, organization_id, actor_user_id, meeting_id, action, created_at)
SELECT id, organization_id, actor_user_id, meeting_id, action, created_at FROM audit_events;
DROP TABLE audit_events;
ALTER TABLE audit_events_next RENAME TO audit_events;
CREATE INDEX audit_events_organization ON audit_events(organization_id, created_at);

CREATE TABLE processing_failures_next (
  organization_id TEXT NOT NULL,
  meeting_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  code TEXT NOT NULL CHECK (code IN ('processing_exhausted', 'usage_limit')),
  attempts INTEGER NOT NULL CHECK (attempts >= 1),
  recorded_at INTEGER NOT NULL,
  PRIMARY KEY (organization_id, meeting_id, generation)
);
INSERT INTO processing_failures_next (organization_id, meeting_id, generation, code, attempts, recorded_at)
SELECT organization_id, meeting_id, generation, code, attempts, recorded_at FROM processing_failures;
DROP TABLE processing_failures;
ALTER TABLE processing_failures_next RENAME TO processing_failures;
