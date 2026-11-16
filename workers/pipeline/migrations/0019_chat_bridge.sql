CREATE TABLE chat_bridge_capabilities (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  meeting_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  issued_by TEXT NOT NULL REFERENCES users(id),
  generation INTEGER NOT NULL CHECK (generation > 0),
  capability_hash TEXT NOT NULL UNIQUE CHECK (length(capability_hash) = 64),
  policy_version INTEGER NOT NULL CHECK (policy_version > 0),
  workspace_version INTEGER NOT NULL CHECK (workspace_version > 0),
  meeting_version INTEGER NOT NULL CHECK (meeting_version > 0),
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX chat_bridge_capabilities_run ON chat_bridge_capabilities(run_id, expires_at);

CREATE TRIGGER chat_bridge_capabilities_rotate AFTER INSERT ON chat_bridge_capabilities
BEGIN
  UPDATE chat_bridge_capabilities SET revoked_at = NEW.created_at
    WHERE organization_id = NEW.organization_id AND meeting_id = NEW.meeting_id AND run_id = NEW.run_id
      AND id != NEW.id AND revoked_at IS NULL AND expires_at > NEW.created_at;
END;
