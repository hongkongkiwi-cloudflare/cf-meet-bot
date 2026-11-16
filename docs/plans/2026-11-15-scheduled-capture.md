# Workspace capture scheduling

## Context

The product has Calendar events and recording ingestion, but no safe event-to-capture dispatch. Existing administrative ingestion fixes meeting identity to run UUID and one configured organization, so it cannot attach a customer's recording to the Calendar meeting that supplied its settings.

## Intended behavior

A configure-authorized workspace member enables a capture policy with an explicit bot invitation email and recording consent acknowledgement. A meeting must have a canonical Meet URL, valid live timing, non-cancelled status, and the bot attendee before it is eligible. Scheduling creates a durable revisioned record, not an immediate audio recording.

At dispatch, the server rechecks event timing, policy, connection version, and cancellation. Trusted server-to-server admission maps a run UUID to the workspace Calendar meeting and processing generation. The browser starts automatically only through that validated schedule.

Host admission and recording activation remain explicit operator gates until the live runtime is proven. Scheduling cannot bypass the browser's permission, visible bot, and devices-off checks. Status must distinguish scheduled, dispatching, waiting for admission, cancelled, and failure from recorded/transcribed/ready.

## Consistency

Schedule keys include workspace, meeting, and revision. Exclusive claims fence duplicate dispatch. Rescheduling or cancelling invalidates older revisions and run admission. Provider timeout ambiguity never triggers a blind second recording. Trusted mapping, not a caller-supplied organization ID, controls R2/D1 ownership.

## Verification

Independent failing-first eligibility tests; SQLite schedule claims and stale/cancel/version races; privileged internal request authentication; tenant-correct ingestion linking results back to the Calendar ID; native stable run-ID startup without changing consent gates; existing product/provider regressions. Real deployment and Meet participation require separate authorization.
