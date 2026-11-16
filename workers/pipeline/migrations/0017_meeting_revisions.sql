CREATE TABLE meeting_revision_heads (
  organization_id TEXT NOT NULL,
  meeting_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  PRIMARY KEY (organization_id, meeting_id, generation)
);

CREATE TABLE meeting_revisions (
  organization_id TEXT NOT NULL,
  meeting_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  revision INTEGER NOT NULL CHECK (revision > 0),
  expected_revision INTEGER NOT NULL CHECK (expected_revision >= 0),
  idempotency_key TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'ready')),
  claim_id TEXT,
  lease_until INTEGER,
  PRIMARY KEY (organization_id, meeting_id, generation, revision),
  UNIQUE (organization_id, meeting_id, generation, idempotency_key),
  CHECK ((claim_id IS NULL) = (lease_until IS NULL))
);

CREATE UNIQUE INDEX meeting_revision_pending ON meeting_revisions (organization_id, meeting_id, generation) WHERE status = 'pending';
