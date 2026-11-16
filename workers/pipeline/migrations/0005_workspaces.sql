CREATE UNIQUE INDEX memberships_one_owner ON memberships(organization_id) WHERE role = 'owner';
CREATE TABLE workspace_invitations (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  email TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  token_hash TEXT NOT NULL UNIQUE,
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  accepted_by TEXT REFERENCES users(id),
  accepted_claim TEXT,
  accepted_at INTEGER
);
CREATE INDEX workspace_invitations_workspace ON workspace_invitations(organization_id, created_at);
CREATE TABLE workspace_transfers (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  previous_owner TEXT NOT NULL REFERENCES users(id),
  next_owner TEXT NOT NULL REFERENCES users(id),
  replacement_personal_id TEXT,
  created_at INTEGER NOT NULL
);
