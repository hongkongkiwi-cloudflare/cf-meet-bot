ALTER TABLE delete_jobs ADD COLUMN first_deleted_at INTEGER;
UPDATE delete_jobs SET first_deleted_at = deleted_at WHERE deleted_at IS NOT NULL;
