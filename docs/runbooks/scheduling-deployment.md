# Scheduling deployment configuration

## Required services

The product app binds `CAPTURE_RUNNER` to `cmt-dev-capture-spike` and `CAPTURE_PIPELINE` to `cmt-dev-pipeline`. A minute cron dispatches due work and reconciles invalidated stops. App and pipeline must use the same D1 database and private artifact bucket.

Secrets are distinct:
- `SCHEDULER_TOKEN`: app-to-runner internal commands, different from the native control token.
- `INGEST_SCHEDULER_TOKEN`: app-to-pipeline trusted run registration, different from ingestion administrative/signing credentials.
- Existing capture-control, ingestion-admin, ingestion-signing, token-encryption, and provider credentials retain their separate roles.

Apply migration `0008_capture_scheduling.sql` after `0007_calendar_settings.sql`. It preserves legacy attempts and outbox rows while allowing trusted Calendar meeting identities. Do not renumber or overwrite an already-applied migration to resolve a local filename collision.

## Pilot constraints

Dispatch uses one global pilot slot. This bounds container creation while live behavior is unproven; it is not production multi-meeting capacity. Unknown starts must be reconciled or cancelled, not blindly retried. A confirmed cancellation must terminate a never-started or partially started run without creating a replacement container.

Scheduled upload capabilities expire from the trusted event end plus fifteen minutes, capped at twenty-four hours from dispatch. The legacy administrative fixture path retains its fifteen-minute capability. Neither grants indefinite recording permission.

## Verification boundary

Worker dry-run builds validate local bundling and binding names, not actual resources, permissions, account quotas, secrets, cron delivery, WebRTC, or Google admission. Provisioning and live testing require explicit operational authorization.
