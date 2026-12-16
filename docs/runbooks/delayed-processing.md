# Delayed meeting processing

## Scope

The delayed pipeline consumes an existing private audio artifact. It does not authorize recording, discover Calendar events, or upload capture recordings. The capture agent's local WAV mode is described in [recording mode](recording-mode.md); it is not automatically connected to R2. A producer must validate tenant access and recording permission before creating processing work.

Default provider: direct Deepgram Nova-3 prerecorded HTTP, using binary WAV requests with model-improvement opt-out. Diarization is not requested in this increment because the verified boolean parameter is deprecated and its replacement has not been pinned. Missing speaker labels stay null. Summary inference uses Cloudflare Workers AI. The reported $200 credit is not a substitute for verified provider billing and privacy settings.

## Processing guarantees

Each job identifies organization, meeting, and generation. A durable claim fences concurrent deliveries. Transcript publication is persisted before summary inference, so a summary retry can reuse it. Stale generations and deletion tombstones prevent logical publication. Provider calls interrupted by ambiguous network failure may still be billable on retry.

All audio and result objects are private. There is no public object URL, unsigned download route, or unauthenticated job-submission endpoint in this increment. R2 writes and relational updates are not atomic together; interrupted or invalidated work may leave private orphan objects requiring retention cleanup.

Result objects are immutable within a generation. A stale owner cannot overwrite a newer artifact. An identical existing object can be reused; a differing existing object causes a visible conflict. A retry after an orphaned nondeterministic summary may therefore require a new generation rather than overwriting the orphan. Generation creation and authenticated recovery tooling are still required product work.

## Local checks

From `workers/pipeline/`, install development dependencies with `pnpm install --ignore-scripts`, then run `pnpm run typecheck`, `pnpm test`, and `pnpm run build` serially. Provider tests inject local responses; SQLite tests exercise the migration and repository SQL in memory. None spends provider credit.

The Wrangler configuration intentionally has no invented D1 database ID. Production deployment requires an actual authorized database binding and resource setup. A deployment-validation failure due to missing setup must be reported, not hidden behind a fake ID.

## Live prerequisites

- Select and authorize Cloudflare account/resources separately.
- Create private R2 storage and a D1 database with the supplied migration only after provisioning approval.
- Install the queue producer only behind real tenant authorization and recording eligibility checks.
- Set Deepgram credentials as Worker secrets. Do not put keys in source, queue bodies, logs, or object names.
- Confirm `mip_opt_out=true` account pricing/retention and credit expiry.
- Verify provider behavior on authorized test audio before claiming production readiness.
- Implement capture-to-R2 uploads and long-meeting segmentation before enabling complete customer recordings.

## Limits and failures

The first processing increment limits buffered audio to 20 MiB and uses a conservative short-transcript summary budget. At 16 kHz mono signed 16-bit PCM, 20 MiB holds roughly eleven minutes before WAV overhead, not a full two-hour meeting. Compressed audio ingestion, segmentation, and hierarchical summaries are required before general long-meeting support. Unsupported recordings must fail rather than be silently truncated. A model response passing JSON and citation checks does not prove factual entailment; human evaluation remains necessary.

A local Workers AI deadline stops waiting, not necessarily remote inference or billing. An ambiguous Deepgram timeout can also duplicate paid work on retry. The summary byte budget can reject an audio recording that passes the audio-size cap; no hierarchical summarization is implemented yet. Exhausted valid jobs are recorded in a content-free failure ledger before the queue's configured dead-letter handling. Results are not marked ready. Before paid transcription or summary calls, the pipeline reserves the job's audio seconds or one summary request against the workspace monthly usage limit. Quota exhaustion becomes a visible usage_limit failure without burning queue retries. The meeting detail and operations failed-job list show failed attempts. A workspace owner or admin can retry from there: the app calls the scheduler-authenticated pipeline retry endpoint, which queues the same job and clears the failure ledger only after queue acceptance. Transcripts already persisted are reused, and duplicate deliveries stay fenced.

Do not treat local mocked provider tests as a live Deepgram or Workers AI result. Do not treat private R2 key prefixes as tenant authorization.
