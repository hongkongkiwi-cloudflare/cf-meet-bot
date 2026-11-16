-- Provisioning must atomically insert the private audio reference and current head.
-- This worker never admits jobs, changes generations, or clears tombstones.
CREATE TABLE meeting_heads (
  organization_id TEXT NOT NULL,
  meeting_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  tombstoned INTEGER NOT NULL DEFAULT 0 CHECK (tombstoned IN (0, 1)),
  PRIMARY KEY (organization_id, meeting_id)
);
CREATE TABLE meeting_jobs (
  organization_id TEXT NOT NULL,
  meeting_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'transcribed', 'ready')),
  tombstoned INTEGER NOT NULL DEFAULT 0 CHECK (tombstoned IN (0, 1)),
  audio_key TEXT NOT NULL,
  transcript_key TEXT,
  summary_key TEXT,
  claim_id TEXT,
  lease_until INTEGER,
  PRIMARY KEY (organization_id, meeting_id, generation),
  CHECK ((claim_id IS NULL) = (lease_until IS NULL)),
  CHECK (state = 'pending' OR transcript_key IS NOT NULL),
  CHECK (state != 'ready' OR summary_key IS NOT NULL)
);
