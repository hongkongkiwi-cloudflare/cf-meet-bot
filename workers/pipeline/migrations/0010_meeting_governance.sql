CREATE TABLE deleted_meetings (
  organization_id TEXT NOT NULL,
  meeting_id TEXT NOT NULL,
  requested_at INTEGER NOT NULL,
  PRIMARY KEY (organization_id, meeting_id)
);
CREATE TABLE delete_jobs (
  organization_id TEXT NOT NULL,
  meeting_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'stop_pending' CHECK (status IN ('stop_pending', 'cleaning', 'deleted')),
  cursor TEXT,
  claim_id TEXT,
  claim_until INTEGER,
  next_attempt_at INTEGER NOT NULL,
  reconcile_until INTEGER NOT NULL,
  last_error TEXT CHECK (last_error IS NULL OR last_error IN ('stop_pending', 'storage_retry', 'write_pending')),
  requested_at INTEGER NOT NULL,
  deleted_at INTEGER,
  PRIMARY KEY (organization_id, meeting_id),
  FOREIGN KEY (organization_id, meeting_id) REFERENCES deleted_meetings(organization_id, meeting_id),
  CHECK ((claim_id IS NULL) = (claim_until IS NULL))
);
CREATE INDEX delete_jobs_due ON delete_jobs(next_attempt_at);
CREATE TABLE retention_policies (
  organization_id TEXT PRIMARY KEY REFERENCES organizations(id),
  audio_days INTEGER NOT NULL DEFAULT 7 CHECK (audio_days BETWEEN 0 AND 3650),
  result_days INTEGER NOT NULL DEFAULT 90 CHECK (result_days BETWEEN 0 AND 3650),
  updated_at INTEGER NOT NULL
);
ALTER TABLE meeting_jobs ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE meeting_jobs ADD COLUMN audio_expires_at INTEGER;
ALTER TABLE meeting_jobs ADD COLUMN results_expires_at INTEGER;
ALTER TABLE meeting_jobs ADD COLUMN audio_deleted_at INTEGER;
CREATE INDEX meeting_jobs_retention ON meeting_jobs(created_at) WHERE tombstoned = 0;
CREATE TABLE retention_cleanup_jobs (
  organization_id TEXT NOT NULL,
  meeting_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  claim_id TEXT,
  claim_until INTEGER,
  next_attempt_at INTEGER NOT NULL,
  completed_at INTEGER,
  last_error TEXT CHECK (last_error IS NULL OR last_error IN ('storage_retry', 'write_pending')),
  PRIMARY KEY (organization_id, meeting_id, generation),
  CHECK ((claim_id IS NULL) = (claim_until IS NULL))
);
CREATE INDEX retention_cleanup_due ON retention_cleanup_jobs(next_attempt_at) WHERE completed_at IS NULL;
