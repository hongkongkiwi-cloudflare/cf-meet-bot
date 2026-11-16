# Workspace capture schedules

## Eligibility and consent

A workspace configure-holder sets a bot invitation email, enables scheduling, and acknowledges the recording-permission policy. Individual meetings must still be scheduled explicitly. Eligibility requires a valid Meet URL, current/future event timing, a non-cancelled event, a connected Calendar account, and the bot attendee on the authoritative synced event.

An invitation email does not provision a Google account or guarantee host admission. Scheduled dispatch starts a browser only. Guest admission, the visible bot identity, disabled devices, and recording activation remain operator-assisted until the real runtime is validated. Do not describe the feature as unattended recording.

## Identity and durability

The schedule stores workspace, Calendar meeting ID, revision, event snapshot, policy and connection versions, and a stable run UUID. A trusted mapping links that run to the meeting's processing generation. Recording upload therefore publishes results under the Calendar meeting rather than an unrelated administrative run ID.

Claims prevent duplicate dispatch; stale event/policy/credential state invalidates the attempt. A timed-out browser-start result is unknown and must not be blindly retried. Durable server state must reject replay even if the native process restarts.

Cancelling invalidates upload admission before attempting a runner stop. Scheduled stop uses a discard path, not the ordinary operator finalization path. A failed stop must remain visible and be retried through reconciliation; invalidated admission alone is not proof that browser/audio processes stopped.

## Deployment

Configure fixed service bindings between the product app, ingestion pipeline, and capture runner. Use distinct machine scheduler and ingestion credentials, never browser-session tokens or customer-supplied destinations. No resource creation, real recording, or deployment is authorized by local tests.

The existing manual administrative bridge remains separate. It is not a customer authorization bypass and must not accept arbitrary organization/meeting identities from a recording upload.

## Limits

Calendar synchronization currently uses a bounded primary-calendar snapshot, not push watches or incremental recurrence history. Resync before relying on changed invitations. The recording size and summary-context limits remain unchanged. Actual Google admission, media continuity, and Cloudflare container behavior remain live acceptance gates.
