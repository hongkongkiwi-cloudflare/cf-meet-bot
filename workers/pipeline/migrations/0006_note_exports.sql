ALTER TABLE oauth_states RENAME TO oauth_states_previous;
CREATE TABLE oauth_states (
  state_hash TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('google', 'linear', 'google_drive', 'slack')),
  purpose TEXT NOT NULL CHECK (purpose IN ('signin', 'calendar', 'linear', 'drive', 'slack')),
  session_hash TEXT,
  organization_id TEXT,
  verifier TEXT NOT NULL,
  nonce TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
INSERT INTO oauth_states SELECT * FROM oauth_states_previous;
DROP TABLE oauth_states_previous;
ALTER TABLE oauth_connections RENAME TO oauth_connections_previous;
CREATE TABLE oauth_connections (
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  provider TEXT NOT NULL CHECK (provider IN ('google', 'linear', 'google_drive', 'slack')),
  encrypted_tokens TEXT NOT NULL,
  version TEXT NOT NULL,
  refresh_claim TEXT,
  refresh_until INTEGER,
  sync_claim TEXT,
  sync_until INTEGER,
  mcp_enabled INTEGER NOT NULL DEFAULT 0 CHECK (mcp_enabled IN (0, 1)),
  mcp_status TEXT NOT NULL DEFAULT 'untested',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (organization_id, provider)
);
INSERT INTO oauth_connections (organization_id, provider, encrypted_tokens, version, refresh_claim, refresh_until, sync_claim, sync_until, mcp_enabled, mcp_status)
SELECT organization_id, provider, encrypted_tokens, version, refresh_claim, refresh_until, sync_claim, sync_until, mcp_enabled, mcp_status FROM oauth_connections_previous;
DROP TABLE oauth_connections_previous;
CREATE TABLE note_exports (
  operation_key TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  meeting_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('google-doc', 'slack')),
  destination TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed', 'unknown')),
  claim_id TEXT NOT NULL,
  lease_until INTEGER NOT NULL,
  provider_version TEXT NOT NULL,
  external_id TEXT,
  url TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (organization_id, meeting_id, generation, kind, destination)
);
