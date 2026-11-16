CREATE TABLE usage_limits (
  organization_id TEXT PRIMARY KEY REFERENCES organizations(id),
  capture_seconds INTEGER NOT NULL CHECK (capture_seconds BETWEEN 0 AND 1000000000),
  transcription_seconds INTEGER NOT NULL CHECK (transcription_seconds BETWEEN 0 AND 1000000000),
  summary_requests INTEGER NOT NULL CHECK (summary_requests BETWEEN 0 AND 1000000000),
  assistant_requests INTEGER NOT NULL CHECK (assistant_requests BETWEEN 0 AND 1000000000)
);
CREATE TABLE usage_operations (
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  operation_id TEXT NOT NULL,
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  month TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('capture_seconds', 'transcription_seconds', 'summary_requests', 'assistant_requests')),
  units INTEGER NOT NULL CHECK (units > 0),
  status TEXT NOT NULL CHECK (status IN ('reserved', 'succeeded', 'unknown', 'released')),
  PRIMARY KEY (organization_id, operation_id)
);
CREATE INDEX usage_operations_month ON usage_operations(organization_id, month, kind, status);
CREATE TABLE audit_events (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  meeting_id TEXT,
  action TEXT NOT NULL CHECK (action IN ('capture_scheduled', 'capture_cancelled', 'meeting_deleted', 'settings_changed', 'tool_approved')),
  created_at INTEGER NOT NULL
);
CREATE INDEX audit_events_organization ON audit_events(organization_id, created_at);
