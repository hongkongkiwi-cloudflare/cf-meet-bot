// Aliases s, e, p and c fence the persisted Calendar snapshot and current workspace consent.
export const SCHEDULE_AUTHORIZATION = `e.organization_id = s.organization_id AND e.id = s.meeting_id
  AND NOT EXISTS (SELECT 1 FROM deleted_meetings d WHERE d.organization_id = s.organization_id AND d.meeting_id = s.meeting_id)
  AND NOT EXISTS (SELECT 1 FROM meeting_heads h WHERE h.organization_id = s.organization_id AND h.meeting_id = s.meeting_id AND h.tombstoned = 1)
  AND e.capture_enabled = 1 AND e.capture_revision = s.revision
  AND e.start_time = s.event_start AND e.meet_url = s.meet_url AND e.status = 'confirmed'
  AND e.connection_version = s.connection_version
  AND c.organization_id = s.organization_id AND c.provider = 'google' AND c.version = s.connection_version
  AND p.organization_id = s.organization_id AND p.enabled = 1 AND p.consent_acknowledged = 1
  AND p.revision = s.policy_revision AND p.bot_email != ''
  AND EXISTS (SELECT 1 FROM json_each(e.attendees_json) a
    WHERE lower(json_extract(a.value, '$.email')) = p.bot_email
    AND coalesce(json_extract(a.value, '$.responseStatus'), '') != 'declined')`;
export const SCOPED_ATTEMPT_LIVE = `EXISTS (SELECT 1 FROM capture_run_bindings b
  JOIN capture_schedules s ON s.id = b.schedule_id
  JOIN calendar_events e ON e.organization_id = s.organization_id AND e.id = s.meeting_id
  JOIN capture_policies p ON p.organization_id = s.organization_id
  JOIN oauth_connections c ON c.organization_id = s.organization_id AND c.provider = 'google'
  WHERE b.run_id = capture_attempts.run_id AND b.organization_id = capture_attempts.organization_id
    AND b.meeting_id = capture_attempts.meeting_id AND b.generation = capture_attempts.generation
    AND s.run_id = b.run_id AND s.generation = b.generation
    AND s.status IN ('dispatched', 'awaiting_admission') AND ${SCHEDULE_AUTHORIZATION})`;
