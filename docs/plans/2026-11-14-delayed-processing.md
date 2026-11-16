# Delayed processing increment

## Context

The product default is prerecorded Deepgram transcription after capture, followed by a Workers AI summary. The customer reports $200 Deepgram credit; eligibility, expiry, and actual charges have not been verified. No paid calls or resource provisioning are authorized by a local build.

The existing Rust capture spike streams to Deepgram without retaining recordings. It remains unchanged by the processing increment. Calendar automation, tenant sessions, upload authorization, capture-to-R2 integration, and the customer UI remain required product work, not completed features.

## Processing boundary

A trusted queue consumer receives organization ID, meeting ID, and generation. It atomically claims work, loads the canonical private audio object, submits bounded audio to Deepgram, persists a normalized transcript, and requests a schema-validated summary. It publishes results only through fenced repository updates. Redelivery reuses persisted transcription. Deletion or generation replacement invalidates the claim and prevents logical result publication.

Private object writes and relational updates are not a distributed transaction. Unreferenced objects may temporarily exist after interruption; production retention/deletion reconciliation must remove them. Never expose an object merely because its key can be guessed.

## Initial limits

Bound audio size and inference context explicitly. Reject an unsupported long recording rather than pretending it was fully processed. Long-call segmentation and hierarchical summaries are subsequent required work. Do not silently truncate source material.

## Acceptance

- Independent tests fail against a skeleton before orchestration implementation.
- Happy path produces evidence-linked summaries.
- Busy, complete, stale, and deleted jobs do not duplicate paid work or publish stale results.
- Summary retries reuse committed transcripts.
- Missing, empty, oversized, or malformed inputs fail visibly.
- Provider errors, invalid output, and storage failures never become ready results.
- Raw audio remains private and secrets/content stay out of logs.
- Real Cloudflare/Deepgram behavior stays unverified until separately authorized live tests.
