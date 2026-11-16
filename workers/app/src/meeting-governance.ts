import type { AuthSession } from "./auth.ts";
import { HttpError } from "./runtime.ts";
import type { Database } from "./runtime.ts";

export interface GovernanceStorage {
  list(options: { prefix: string; cursor?: string; limit: number }): Promise<{
    objects: Array<{ key: string }>;
    truncated: boolean;
    cursor?: string;
  }>;
  delete(keys: string | string[]): Promise<void>;
}
export interface GovernanceEnv {
  JOBS: Database;
  ARTIFACTS: GovernanceStorage;
  // True confirms every run for this meeting is stopped, including ambiguous starts.
  stopCapture(organizationId: string, meetingId: string): Promise<boolean>;
}
export interface RetentionPolicy { audioDays: number; resultDays: number }
export interface DeletionResult { status: "deleting" | "deleted"; id: string }
export interface GovernanceSweep { examined: number; completed: number; pending: number }

const DAY = 86400_000;
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
type Identity = { organization_id: string; meeting_id: string };
function prefix(row: Identity): string {
  if (!ID.test(row.organization_id) || !ID.test(row.meeting_id)) throw new HttpError(404, "Meeting not found");
  return `organizations/${row.organization_id}/meetings/${row.meeting_id}/`;
}
async function membership(env: GovernanceEnv, auth: AuthSession, configure = false): Promise<void> {
  const row = await env.JOBS.prepare("SELECT role FROM memberships WHERE organization_id = ? AND user_id = ?")
    .bind(auth.organizationId, auth.userId).first<{ role: string }>();
  if (!row || (configure && row.role !== "owner" && row.role !== "admin")) throw new HttpError(403, "Workspace permission required");
}
export async function getRetentionPolicy(env: GovernanceEnv, auth: AuthSession): Promise<RetentionPolicy> {
  await membership(env, auth);
  const row = await env.JOBS.prepare("SELECT audio_days, result_days FROM retention_policies WHERE organization_id = ?")
    .bind(auth.organizationId).first<{ audio_days: number; result_days: number }>();
  return { audioDays: row?.audio_days ?? 7, resultDays: row?.result_days ?? 90 };
}
export async function saveRetentionPolicy(env: GovernanceEnv, auth: AuthSession, body: Record<string, unknown>): Promise<RetentionPolicy> {
  await membership(env, auth, true);
  const { audioDays, resultDays } = body;
  if (Object.keys(body).some(key => key !== "audioDays" && key !== "resultDays") || typeof audioDays !== "number" || !Number.isInteger(audioDays) || audioDays < 0 || audioDays > 3650 ||
      typeof resultDays !== "number" || !Number.isInteger(resultDays) || resultDays < 0 || resultDays > 3650) throw new HttpError(400, "Retention days must be integers between 0 and 3650");
  await env.JOBS.prepare(`INSERT INTO retention_policies (organization_id, audio_days, result_days, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (organization_id) DO UPDATE SET audio_days = excluded.audio_days, result_days = excluded.result_days, updated_at = excluded.updated_at`)
    .bind(auth.organizationId, audioDays, resultDays, Date.now()).run();
  return { audioDays, resultDays };
}
// Results-expiry defers to an in-flight processing claim: the lease gate on the first statement
// decides atomically inside the batch, and every later statement is a no-op unless that tombstone
// committed, so a claim acquired mid-sweep can neither be tombstoned nor lose publication.
async function enqueue(env: GovernanceEnv, row: Identity, now: number, deferToProcessing = false): Promise<boolean> {
  prefix(row);
  const args = [row.organization_id, row.meeting_id];
  const jobTombstone = deferToProcessing
    ? env.JOBS.prepare("UPDATE meeting_jobs SET tombstoned = 1 WHERE organization_id = ? AND meeting_id = ? AND (lease_until IS NULL OR lease_until <= ?)").bind(...args, now)
    : env.JOBS.prepare("UPDATE meeting_jobs SET tombstoned = 1 WHERE organization_id = ? AND meeting_id = ?").bind(...args);
  const committed = deferToProcessing
    ? " AND EXISTS (SELECT 1 FROM meeting_jobs c WHERE c.organization_id = ? AND c.meeting_id = ? AND c.tombstoned = 1)"
    : "";
  const committedArgs = deferToProcessing ? args : [];
  const results = await env.JOBS.batch([
    jobTombstone,
    env.JOBS.prepare(`INSERT INTO deleted_meetings (organization_id, meeting_id, requested_at) SELECT ?, ?, ? WHERE 1 = 1${committed} ON CONFLICT DO NOTHING`)
      .bind(...args, now, ...committedArgs),
    env.JOBS.prepare(`INSERT INTO delete_jobs (organization_id, meeting_id, next_attempt_at, reconcile_until, requested_at)
      SELECT ?, ?, ?, ?, ? WHERE 1 = 1${committed} ON CONFLICT DO NOTHING`).bind(...args, now, now + DAY, now, ...committedArgs),
    env.JOBS.prepare(`UPDATE meeting_heads SET tombstoned = 1 WHERE organization_id = ? AND meeting_id = ?${committed}`).bind(...args, ...committedArgs),
    env.JOBS.prepare(`UPDATE capture_attempts SET tombstoned = 1, current = 0 WHERE organization_id = ? AND meeting_id = ?${committed}`).bind(...args, ...committedArgs),
    env.JOBS.prepare(`UPDATE calendar_events SET capture_enabled = 0, capture_revision = capture_revision + 1, status = 'cancelled' WHERE organization_id = ? AND id = ?${committed}`).bind(...args, ...committedArgs),
    env.JOBS.prepare(`UPDATE capture_schedules SET status = 'invalidated' WHERE organization_id = ? AND meeting_id = ? AND status != 'completed'${committed}`).bind(...args, ...committedArgs),
  ]) as Array<{ meta: { changes: number } }>;
  return results[0].meta.changes === 1;
}
export async function requestMeetingDeletion(env: GovernanceEnv, auth: AuthSession, meetingId: string): Promise<DeletionResult> {
  const row = { organization_id: auth.organizationId, meeting_id: meetingId };
  prefix(row);
  await membership(env, auth, true);
  const existing = await env.JOBS.prepare("SELECT status FROM delete_jobs WHERE organization_id = ? AND meeting_id = ?")
    .bind(auth.organizationId, meetingId).first<{ status: string }>();
  if (existing) return { id: meetingId, status: existing.status === "deleted" ? "deleted" : "deleting" };
  const visible = await env.JOBS.prepare(`SELECT 1 FROM calendar_events WHERE organization_id = ? AND id = ?
    UNION ALL SELECT 1 FROM meeting_heads h JOIN meeting_jobs j ON j.organization_id = h.organization_id AND j.meeting_id = h.meeting_id AND j.generation = h.generation
    WHERE h.organization_id = ? AND h.meeting_id = ? AND h.tombstoned = 0 AND j.tombstoned = 0 LIMIT 1`)
    .bind(auth.organizationId, meetingId, auth.organizationId, meetingId).first();
  if (!visible) throw new HttpError(404, "Meeting not found");
  await enqueue(env, row, Date.now());
  // The tombstone transaction must commit before any remote cancellation request.
  try { await env.stopCapture(auth.organizationId, meetingId); } catch { /* Durable sweep retries ambiguous stops. */ }
  return { id: meetingId, status: "deleting" };
}
async function activeWrites(env: GovernanceEnv, row: Identity, now: number): Promise<boolean> {
  const args = [row.organization_id, row.meeting_id, now];
  return !!await env.JOBS.prepare(`SELECT 1 FROM meeting_jobs WHERE organization_id = ? AND meeting_id = ? AND lease_until > ?
    UNION ALL SELECT 1 FROM capture_attempts WHERE organization_id = ? AND meeting_id = ? AND claim_until > ?
    UNION ALL SELECT 1 FROM note_exports WHERE organization_id = ? AND meeting_id = ? AND lease_until > ? AND status IN ('pending', 'unknown')
    UNION ALL SELECT 1 FROM linear_exports WHERE organization_id = ? AND meeting_id = ? AND lease_until > ? AND status IN ('pending', 'unknown')
    UNION ALL SELECT 1 FROM meeting_revisions WHERE organization_id = ? AND meeting_id = ? AND lease_until > ? AND status = 'pending' LIMIT 1`)
    .bind(...args, ...args, ...args, ...args, ...args).first();
}
async function cleanPrefix(env: GovernanceEnv, row: Identity, deadline: number): Promise<boolean> {
  const base = prefix(row);
  // Restart at the prefix on every pass so pagination cannot skip concurrent late writes.
  for (let page = 0; page < 10; page++) {
    const listed = await env.ARTIFACTS.list({ prefix: base, limit: 1000 });
    if (listed.objects.some(item => !item.key.startsWith(base))) throw new Error("Invalid artifact key");
    if (Date.now() >= deadline) throw new Error("Cleanup lease expired");
    if (!listed.objects.length) return !listed.truncated;
    await env.ARTIFACTS.delete(listed.objects.map(item => item.key));
  }
  return false;
}
async function cleanMetadata(env: GovernanceEnv, row: Identity): Promise<void> {
  const args = [row.organization_id, row.meeting_id];
  await env.JOBS.batch([
    env.JOBS.prepare(`UPDATE rsvp_operations SET self_response = NULL WHERE organization_id = ? AND google_event_id IN
      (SELECT google_event_id FROM calendar_events WHERE organization_id = ? AND id = ?)` ).bind(row.organization_id, ...args),
    env.JOBS.prepare("DELETE FROM calendar_events WHERE organization_id = ? AND id = ?").bind(...args),
    env.JOBS.prepare("DELETE FROM meeting_settings WHERE organization_id = ? AND meeting_id = ?").bind(...args),
    env.JOBS.prepare("DELETE FROM assistant_meeting_settings WHERE organization_id = ? AND meeting_id = ?").bind(...args),
    env.JOBS.prepare("DELETE FROM meeting_revision_heads WHERE organization_id = ? AND meeting_id = ?").bind(...args),
    env.JOBS.prepare("DELETE FROM meeting_revisions WHERE organization_id = ? AND meeting_id = ?").bind(...args),
    env.JOBS.prepare("UPDATE assistant_events SET status = 'blocked' WHERE organization_id = ? AND meeting_id = ? AND status = 'claimed'").bind(...args),
    env.JOBS.prepare("DELETE FROM processing_outbox WHERE organization_id = ? AND meeting_id = ?").bind(...args),
    env.JOBS.prepare("DELETE FROM capture_attempts WHERE organization_id = ? AND meeting_id = ?").bind(...args),
    env.JOBS.prepare("DELETE FROM processing_failures WHERE organization_id = ? AND meeting_id = ?").bind(...args),
    env.JOBS.prepare("DELETE FROM meeting_jobs WHERE organization_id = ? AND meeting_id = ?").bind(...args),
    env.JOBS.prepare("DELETE FROM retention_cleanup_jobs WHERE organization_id = ? AND meeting_id = ?").bind(...args),
    env.JOBS.prepare("UPDATE capture_schedules SET meet_url = '' WHERE organization_id = ? AND meeting_id = ?").bind(...args),
    env.JOBS.prepare("UPDATE note_exports SET destination = operation_key, fingerprint = '', provider_version = '', external_id = NULL, url = NULL WHERE organization_id = ? AND meeting_id = ?").bind(...args),
    env.JOBS.prepare("UPDATE linear_exports SET issue_id = NULL, issue_url = NULL WHERE organization_id = ? AND meeting_id = ?").bind(...args),
  ]);
}
export async function sweepMeetingDeletions(env: GovernanceEnv, now = Date.now()): Promise<GovernanceSweep> {
  const rows = await env.JOBS.prepare(`SELECT organization_id, meeting_id FROM delete_jobs WHERE next_attempt_at <= ?
    AND (claim_until IS NULL OR claim_until <= ?) AND (status != 'deleted' OR reconcile_until >= ?) ORDER BY next_attempt_at LIMIT 10`)
    .bind(now, now, now).all<Identity>();
  const result = { examined: 0, completed: 0, pending: 0 };
  for (const row of rows.results) {
    const claim = crypto.randomUUID(), args = [row.organization_id, row.meeting_id];
    const acquired = await env.JOBS.prepare(`UPDATE delete_jobs SET claim_id = ?, claim_until = ? WHERE organization_id = ? AND meeting_id = ?
      AND (claim_until IS NULL OR claim_until <= ?)`).bind(claim, now + 60_000, ...args, now).run();
    if (!acquired.meta.changes) continue;
    result.examined++;
    let error: "stop_pending" | "write_pending" | "storage_retry" | null = "stop_pending";
    try {
      prefix(row);
      if (await env.stopCapture(row.organization_id, row.meeting_id)) {
        error = "write_pending";
        if (!await activeWrites(env, row, now)) {
          error = "storage_retry";
          if (await cleanPrefix(env, row, now + 60_000)) {
            if (Date.now() >= now + 60_000) throw new Error("Cleanup lease expired");
            await cleanMetadata(env, row);
            error = null;
          }
        }
      }
    } catch { /* Only bounded error codes are persisted, never provider content. */ }
    const updated = await env.JOBS.prepare(`UPDATE delete_jobs SET status = ?, claim_id = NULL, claim_until = NULL, next_attempt_at = ?, last_error = ?,
      deleted_at = CASE WHEN ? IS NULL THEN COALESCE(deleted_at, ?) ELSE NULL END,
      first_deleted_at = CASE WHEN ? IS NULL THEN COALESCE(first_deleted_at, ?) ELSE first_deleted_at END
      WHERE organization_id = ? AND meeting_id = ? AND claim_id = ? AND claim_until > ?`)
      .bind(error === null ? "deleted" : error === "stop_pending" ? "stop_pending" : "cleaning", now + (error ? 60_000 : 300_000), error, error, now, error, now, ...args, claim, Date.now()).run();
    if (error || !updated.meta.changes) result.pending++; else result.completed++;
  }
  return result;
}
export async function sweepRetention(env: GovernanceEnv, now = Date.now()): Promise<GovernanceSweep> {
  const rows = await env.JOBS.prepare(`SELECT j.organization_id, j.meeting_id, j.generation, j.audio_key,
    COALESCE(j.results_expires_at, j.created_at + COALESCE(p.result_days, 90) * ?) AS results_expiry
    FROM meeting_jobs j LEFT JOIN retention_policies p ON p.organization_id = j.organization_id
    WHERE j.tombstoned = 0 AND j.created_at > 0 AND NOT EXISTS
      (SELECT 1 FROM deleted_meetings d WHERE d.organization_id = j.organization_id AND d.meeting_id = j.meeting_id)
    AND ((j.state = 'ready' OR (EXISTS (SELECT 1 FROM processing_failures f WHERE f.organization_id = j.organization_id AND f.meeting_id = j.meeting_id AND f.generation = j.generation)
        AND (j.lease_until IS NULL OR j.lease_until <= ?)))
      AND COALESCE(j.results_expires_at, j.created_at + COALESCE(p.result_days, 90) * ?) <= ? OR
      (j.state = 'ready' AND j.audio_deleted_at IS NULL AND COALESCE(j.audio_expires_at, j.created_at + COALESCE(p.audio_days, 7) * ?) <= ?) OR
      EXISTS (SELECT 1 FROM retention_cleanup_jobs rc WHERE rc.organization_id = j.organization_id AND rc.meeting_id = j.meeting_id
        AND rc.generation = j.generation AND rc.completed_at IS NULL AND rc.next_attempt_at <= ? AND (rc.claim_until IS NULL OR rc.claim_until <= ?)))
    ORDER BY j.created_at LIMIT 10`).bind(DAY, now, DAY, now, DAY, now, now, now)
    .all<Identity & { generation: number; audio_key: string; results_expiry: number }>();
  const result = { examined: 0, completed: 0, pending: 0 };
  for (const row of rows.results) {
    result.examined++;
    if (row.results_expiry <= now) {
      await enqueue(env, row, now, true);
      result.pending++;
      continue;
    }
    const args = [row.organization_id, row.meeting_id, row.generation];
    await env.JOBS.prepare(`INSERT INTO retention_cleanup_jobs (organization_id, meeting_id, generation, next_attempt_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`).bind(...args, now).run();
    const claim = crypto.randomUUID();
    const acquired = await env.JOBS.prepare(`UPDATE retention_cleanup_jobs SET claim_id = ?, claim_until = ? WHERE organization_id = ? AND meeting_id = ? AND generation = ?
      AND completed_at IS NULL AND next_attempt_at <= ? AND (claim_until IS NULL OR claim_until <= ?)`)
      .bind(claim, now + 60_000, ...args, now, now).run();
    if (!acquired.meta.changes) { result.pending++; continue; }
    let error: "write_pending" | "storage_retry" | null = "write_pending";
    try {
      if (!await activeWrites(env, row, now)) {
        error = "storage_retry";
        const canonical = `${prefix(row)}generations/${row.generation}/audio`;
        if (!Number.isSafeInteger(row.generation) || row.generation < 1 ||
            (row.audio_key !== canonical && row.audio_key !== `${canonical}/manifest.json`)) throw new Error("Invalid audio reference");
        if (Date.now() >= now + 60_000) throw new Error("Cleanup lease expired");
        if (row.audio_key === canonical) await env.ARTIFACTS.delete(canonical);
        else {
          let empty = false;
          for (let page = 0; page < 10; page++) {
            const listed = await env.ARTIFACTS.list({ prefix: `${canonical}/`, limit: 1000 });
            if (listed.objects.some(item => !item.key.startsWith(`${canonical}/`))) throw new Error("Invalid audio key");
            if (Date.now() >= now + 60_000) throw new Error("Cleanup lease expired");
            if (!listed.objects.length) { empty = !listed.truncated; break; }
            await env.ARTIFACTS.delete(listed.objects.map(item => item.key));
          }
          if (!empty) throw new Error("Audio cleanup pending");
        }
        if (Date.now() >= now + 60_000) throw new Error("Cleanup lease expired");
        const marker = await env.JOBS.prepare("UPDATE meeting_jobs SET audio_deleted_at = ? WHERE organization_id = ? AND meeting_id = ? AND generation = ? AND tombstoned = 0")
          .bind(now, ...args).run();
        // Zero changes means the row was concurrently tombstoned: we no longer own it, so completion stays pending.
        error = marker.meta.changes ? null : "write_pending";
      }
    } catch { /* The durable row remains retryable. */ }
    const finalized = await env.JOBS.prepare(`UPDATE retention_cleanup_jobs SET claim_id = NULL, claim_until = NULL, next_attempt_at = ?, completed_at = ?, last_error = ?
      WHERE organization_id = ? AND meeting_id = ? AND generation = ? AND claim_id = ?`).bind(now + 60_000, error ? null : now, error, ...args, claim).run();
    if (error || !finalized.meta.changes) result.pending++; else result.completed++;
  }
  return result;
}
// Chunks are uploaded before a meeting job exists, so an expired attempt that never completed its
// manifest leaves private audio with no retention candidate. The attempt row stays as the durable
// retired fence (deleting it would let the same expired run id register a fresh capability), and
// retention_cleanup_jobs carries durable progress so interrupted cleanups resume fairly.
export async function sweepOrphanAttempts(env: GovernanceEnv, now = Date.now()): Promise<GovernanceSweep> {
  await env.JOBS.prepare(`INSERT INTO retention_cleanup_jobs (organization_id, meeting_id, generation, next_attempt_at)
    SELECT a.organization_id, a.meeting_id, a.generation, ? FROM capture_attempts a
    WHERE a.accepted = 0 AND a.tombstoned = 0 AND a.current = 1 AND a.expires_at <= ? AND (a.claim_until IS NULL OR a.claim_until <= ?)
    AND NOT EXISTS (SELECT 1 FROM deleted_meetings d WHERE d.organization_id = a.organization_id AND d.meeting_id = a.meeting_id)
    AND NOT EXISTS (SELECT 1 FROM meeting_jobs j WHERE j.organization_id = a.organization_id AND j.meeting_id = a.meeting_id AND j.generation = a.generation)
    AND NOT EXISTS (SELECT 1 FROM retention_cleanup_jobs rc WHERE rc.organization_id = a.organization_id AND rc.meeting_id = a.meeting_id AND rc.generation = a.generation)
    ORDER BY a.expires_at LIMIT 10`)
    .bind(now, now - DAY, now).run();
  const rows = await env.JOBS.prepare(`SELECT a.run_id, a.organization_id, a.meeting_id, a.generation, a.tombstoned FROM capture_attempts a
    JOIN retention_cleanup_jobs rc ON rc.organization_id = a.organization_id AND rc.meeting_id = a.meeting_id AND rc.generation = a.generation
    WHERE a.accepted = 0 AND a.expires_at <= ? AND (a.claim_until IS NULL OR a.claim_until <= ?)
    AND (a.tombstoned = 0 AND a.current = 1 OR a.tombstoned = 1 AND a.current = 0)
    AND NOT EXISTS (SELECT 1 FROM deleted_meetings d WHERE d.organization_id = a.organization_id AND d.meeting_id = a.meeting_id)
    AND NOT EXISTS (SELECT 1 FROM meeting_jobs j WHERE j.organization_id = a.organization_id AND j.meeting_id = a.meeting_id AND j.generation = a.generation)
    AND rc.completed_at IS NULL AND rc.next_attempt_at <= ? AND (rc.claim_until IS NULL OR rc.claim_until <= ?)
    ORDER BY a.tombstoned, a.expires_at LIMIT 10`).bind(now - DAY, now, now, now).all<Identity & { run_id: string; generation: number; tombstoned: number }>();
  const result = { examined: 0, completed: 0, pending: 0 };
  for (const row of rows.results) {
    result.examined++;
    const rcArgs = [row.organization_id, row.meeting_id, row.generation];
    const rcClaim = crypto.randomUUID();
    const acquired = await env.JOBS.prepare(`UPDATE retention_cleanup_jobs SET claim_id = ?, claim_until = ?
      WHERE organization_id = ? AND meeting_id = ? AND generation = ?
      AND completed_at IS NULL AND next_attempt_at <= ? AND (claim_until IS NULL OR claim_until <= ?)`)
      .bind(rcClaim, now + 60_000, ...rcArgs, now, now).run();
    if (!acquired.meta.changes) { result.pending++; continue; }
    let error: "write_pending" | "storage_retry" | null = "write_pending";
    try {
      if (row.tombstoned === 0) {
        // Retire the identity before touching storage: a dead run can neither upload nor
        // re-register while its row exists, and a losing concurrent sweep claims nothing.
        const claimed = await env.JOBS.prepare(`UPDATE capture_attempts SET tombstoned = 1, current = 0
          WHERE run_id = ? AND organization_id = ? AND meeting_id = ? AND generation = ?
          AND accepted = 0 AND tombstoned = 0 AND current = 1 AND expires_at <= ?`)
          .bind(row.run_id, ...rcArgs, now - DAY).run();
        if (!claimed.meta.changes) throw new Error("retire lost to the deletion flow");
      }
      error = "storage_retry";
      const base = `${prefix(row)}generations/${row.generation}/audio`;
      let empty = false;
      for (let page = 0; page < 10; page++) {
        if (Date.now() >= now + 60_000) throw new Error("Cleanup lease expired");
        const listed = await env.ARTIFACTS.list({ prefix: base, limit: 1000 });
        if (listed.objects.some(item => !item.key.startsWith(base))) throw new Error("Invalid audio key");
        if (!listed.objects.length) { empty = !listed.truncated; break; }
        await env.ARTIFACTS.delete(listed.objects.map(item => item.key));
      }
      if (!empty) throw new Error("Audio cleanup pending");
      error = null;
    } catch { /* The durable row remains retryable; only bounded codes persist. */ }
    const finalized = await env.JOBS.prepare(`UPDATE retention_cleanup_jobs SET claim_id = NULL, claim_until = NULL, next_attempt_at = ?, completed_at = ?, last_error = ?
      WHERE organization_id = ? AND meeting_id = ? AND generation = ? AND claim_id = ?`)
      .bind(now + (error ? 60_000 : 300_000), error ? null : now, error, ...rcArgs, rcClaim).run();
    if (error || !finalized.meta.changes) result.pending++; else result.completed++;
  }
  return result;
}
