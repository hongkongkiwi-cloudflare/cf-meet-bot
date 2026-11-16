CREATE TABLE assistant_tool_approvals (
  approval_version INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  connection_version TEXT NOT NULL,
  approved_by TEXT NOT NULL REFERENCES users(id),
  tools_json TEXT NOT NULL,
  tool_data_audience TEXT NOT NULL CHECK (tool_data_audience IN ('private', 'meeting')),
  created_at INTEGER NOT NULL
);
CREATE INDEX assistant_tool_approvals_workspace ON assistant_tool_approvals(organization_id, approval_version DESC);

-- Claims never expire: an ambiguous provider outcome must not replay an event.
CREATE TABLE assistant_events (
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  meeting_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  workspace_version INTEGER NOT NULL,
  meeting_version INTEGER NOT NULL,
  approval_version INTEGER,
  status TEXT NOT NULL CHECK (status IN ('claimed', 'ignored', 'blocked', 'failed', 'replied')),
  created_at INTEGER NOT NULL,
  completed_at INTEGER,
  PRIMARY KEY (organization_id, meeting_id, run_id, event_id)
);
