# Capture to private processing

## Implemented path and limits

The integration connects a successfully finalized, explicitly stopped recording to the delayed pipeline. It is an administrator-controlled test path, not organization sign-in or a multi-tenant customer API. Real Meet admission/audio and Cloudflare execution still require a controlled live test.

The capture agent uses a fixed ingestion origin from server configuration. It registers its run UUID, receives a run-bound capability, and uploads only its validated private WAV to the same origin. It never accepts an upload URL from a meeting request. Redirects are disabled. Raw provider responses, credentials, and recordings must not enter logs.

The pipeline fixes the organization from server configuration, uses run UUID as meeting ID and generation 1, validates the complete WAV, writes private immutable R2 audio, then atomically admits the head/job and durable queue outbox entry. Queue dispatch can be repeated after interruption; processing claims tolerate duplicate deliveries. An outbox is not an exactly-once queue guarantee.

## Configuration

Capture Worker/container:
- `CAPTURE_MODE=recording`.
- Existing `CAPTURE_AUTH_TOKEN` controls the local bot.
- `INGEST_BASE_URL` is the bare HTTPS origin of the authorized pipeline deployment, with no path/query/credentials.
- `INGEST_ADMIN_TOKEN` is a separate upload-registration credential, not the capture token.

Pipeline:
- `INGEST_ADMIN_TOKEN` authorizes registration.
- `INGEST_SIGNING_KEY` signs run-bound capabilities and must be separate from administrative credentials.
- `INGEST_ORGANIZATION_ID` is an explicit server-owned test organization ID.
- Existing private R2, D1, processing queue, and Workers AI bindings plus the Deepgram secret are required.
- Apply the capture-ingestion migration after the existing processing migrations.

Store all credentials using Worker secrets or private process environments. Do not commit them, put them in URLs, or paste them into status screenshots.

## Operator flow

1. Configure the deployed test pipeline and capture runner. Deployment and billable resource creation require separate authorization.
2. Start a controlled Meet using the existing consent acknowledgement and visible guest-bot procedure.
3. Verify admission, disabled devices, and participant recording permission; activate capture.
4. Stop through the authenticated operator control. Only successful recording finalization proceeds to upload.
5. Inspect upload status separately from recording status. A local recording can succeed while upload fails. Failed upload retains local audio; it must never be reported as uploaded or summarized. Accepted upload removes the owned local run directory. If that cleanup fails, status remains uploaded with a distinct local-cleanup warning rather than claiming the file was deleted.
6. Verify durable admission and queue processing. Accepted upload means processing work exists, not that transcription/summary is complete.

Native upload status is `disabled`, `pending`, `uploaded`, or `failed`. The upload operation makes up to three automatic attempts within a five-minute upload deadline. Individual HTTP requests have a ninety-second timeout, and the server allows sixty seconds to read a bounded audio body. Slower transfers can still fail visibly. `/stop` waits for supervision, including existing child cleanup; it has no hard five-minute total response guarantee. There is not yet a separate manual retry-upload endpoint.

The local WAV limit remains 20 MiB, roughly eleven minutes of PCM. There is no automatic long-meeting segmentation or hierarchy in this integration. A summary context limit can still reject a recording that fits the byte cap.

## Security and recovery

Registration retries recover the same persisted capability without extending its expiry. Tokens are bound to a run, organization, generation, expiry, and byte cap. Database persistence stores token hashes, not bearer credentials. Expired/deleted/stale attempts fail closed.

Identical uploads are idempotent; a different checksum cannot overwrite admitted audio. Private orphan objects may remain if storage succeeds but admission fails. Retention reconciliation is still required. Outbox repair must run through the scheduled internal dispatcher, not an unauthenticated administrative route.

This path does not automate Google admission, bypass host policy, or prove real meeting audio capture. No infrastructure, credit usage, or participant permission is implied by successful local tests.
