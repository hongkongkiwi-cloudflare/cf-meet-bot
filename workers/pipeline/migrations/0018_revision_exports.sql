CREATE TABLE linear_exports_revision (
  operation_key TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  meeting_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  action_index INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed', 'unknown')),
  claim_id TEXT NOT NULL,
  lease_until INTEGER NOT NULL,
  issue_id TEXT,
  issue_url TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (organization_id, meeting_id, generation, revision, action_index)
);
INSERT INTO linear_exports_revision (operation_key, organization_id, meeting_id, generation, action_index, status, claim_id, lease_until, issue_id, issue_url, created_at)
SELECT operation_key, organization_id, meeting_id, generation, action_index, status, claim_id, lease_until, issue_id, issue_url, created_at FROM linear_exports;
DROP TABLE linear_exports;
ALTER TABLE linear_exports_revision RENAME TO linear_exports;

CREATE TABLE note_exports_revision (
  operation_key TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  meeting_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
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
  UNIQUE (organization_id, meeting_id, generation, revision, kind, destination)
);
INSERT INTO note_exports_revision (operation_key, organization_id, meeting_id, generation, kind, destination, fingerprint, status, claim_id, lease_until, provider_version, external_id, url, created_at)
SELECT operation_key, organization_id, meeting_id, generation, kind, destination, fingerprint, status, claim_id, lease_until, provider_version, external_id, url, created_at FROM note_exports;
DROP TABLE note_exports;
ALTER TABLE note_exports_revision RENAME TO note_exports;
