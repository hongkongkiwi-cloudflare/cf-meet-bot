CREATE TABLE users (
  id TEXT PRIMARY KEY,
  google_sub TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE organizations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  personal_user_id TEXT UNIQUE REFERENCES users(id)
);
CREATE TABLE memberships (
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
  PRIMARY KEY (organization_id, user_id)
);
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  csrf_token TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE oauth_states (
  state_hash TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('google', 'linear')),
  purpose TEXT NOT NULL CHECK (purpose IN ('signin', 'calendar', 'linear')),
  session_hash TEXT,
  organization_id TEXT,
  verifier TEXT NOT NULL,
  nonce TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE oauth_connections (
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  provider TEXT NOT NULL CHECK (provider IN ('google', 'linear')),
  encrypted_tokens TEXT NOT NULL,
  version TEXT NOT NULL,
  refresh_claim TEXT,
  refresh_until INTEGER,
  sync_claim TEXT,
  sync_until INTEGER,
  mcp_enabled INTEGER NOT NULL DEFAULT 0 CHECK (mcp_enabled IN (0, 1)),
  mcp_status TEXT NOT NULL DEFAULT 'untested',
  PRIMARY KEY (organization_id, provider)
);
CREATE TABLE organization_settings (
  organization_id TEXT PRIMARY KEY REFERENCES organizations(id),
  model TEXT NOT NULL,
  prompt TEXT NOT NULL DEFAULT 'Summarize supported decisions and action items concisely.',
  language TEXT NOT NULL DEFAULT 'English',
  linear_json TEXT NOT NULL DEFAULT '{"teamId":null,"projectId":null,"assigneeId":null,"labelIds":[]}'
);
CREATE TABLE meeting_settings (
  organization_id TEXT NOT NULL,
  meeting_id TEXT NOT NULL,
  model TEXT,
  prompt TEXT,
  language TEXT,
  PRIMARY KEY (organization_id, meeting_id)
);
CREATE TABLE calendar_events (
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  id TEXT NOT NULL,
  google_event_id TEXT NOT NULL,
  title TEXT NOT NULL,
  start_time TEXT NOT NULL,
  end_time TEXT NOT NULL,
  meet_url TEXT,
  status TEXT NOT NULL,
  synced_at INTEGER NOT NULL,
  PRIMARY KEY (organization_id, id),
  UNIQUE (organization_id, google_event_id)
);
CREATE INDEX calendar_events_upcoming ON calendar_events(organization_id, start_time);
CREATE TABLE linear_exports (
  operation_key TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  meeting_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  action_index INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed', 'unknown')),
  claim_id TEXT NOT NULL,
  lease_until INTEGER NOT NULL,
  issue_id TEXT,
  issue_url TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (organization_id, meeting_id, generation, action_index)
);
