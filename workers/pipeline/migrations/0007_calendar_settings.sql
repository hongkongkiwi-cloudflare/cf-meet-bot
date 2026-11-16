CREATE TABLE calendar_settings (
  organization_id TEXT PRIMARY KEY REFERENCES organizations(id),
  lookahead_days INTEGER NOT NULL DEFAULT 30 CHECK (lookahead_days BETWEEN 1 AND 90),
  reminder_minutes INTEGER NOT NULL DEFAULT 10 CHECK (reminder_minutes BETWEEN 0 AND 60)
);
