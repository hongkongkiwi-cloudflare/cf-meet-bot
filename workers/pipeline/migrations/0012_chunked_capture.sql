ALTER TABLE capture_attempts ADD COLUMN format TEXT NOT NULL DEFAULT 'legacy' CHECK (format IN ('legacy', 'chunked-v1'));
ALTER TABLE capture_attempts ADD COLUMN max_total_samples INTEGER;
ALTER TABLE capture_attempts ADD COLUMN max_chunks INTEGER;
ALTER TABLE capture_attempts ADD COLUMN claim_kind TEXT CHECK (claim_kind IN ('chunk', 'manifest'));
ALTER TABLE capture_attempts ADD COLUMN claim_seq INTEGER;
ALTER TABLE capture_attempts ADD COLUMN manifest_digest TEXT CHECK (manifest_digest IS NULL OR length(manifest_digest) = 64);

CREATE TABLE capture_chunks (
  run_id TEXT NOT NULL REFERENCES capture_attempts(run_id) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK (seq >= 0 AND seq < 18),
  start_sample INTEGER NOT NULL CHECK (start_sample >= 0),
  sample_count INTEGER NOT NULL CHECK (sample_count > 0 AND start_sample + sample_count <= 172800000),
  wav_bytes INTEGER NOT NULL CHECK (wav_bytes = 44 + 2 * sample_count AND wav_bytes <= 20971520),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
  accepted INTEGER NOT NULL DEFAULT 0 CHECK (accepted IN (0, 1)),
  PRIMARY KEY (run_id, seq)
);
