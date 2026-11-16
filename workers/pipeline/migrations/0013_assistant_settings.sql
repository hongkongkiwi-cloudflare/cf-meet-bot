CREATE TABLE assistant_workspace_settings (
  organization_id TEXT PRIMARY KEY REFERENCES organizations(id),
  settings_json TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE assistant_meeting_settings (
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  meeting_id TEXT NOT NULL,
  settings_json TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (organization_id, meeting_id)
);
