# Product status

## Implemented baseline

The Rust capture experiment has authenticated operator controls and a container image. It has local policy tests and image smoke evidence. Actual Google Meet audio, admission, and execution on Cloudflare remain unproven.

The delayed-processing package handles an existing private audio artifact through Deepgram prerecorded transcription, persisted checkpoints, Workers AI summaries, and fenced publication. The capture agent now defaults to a private bounded local WAV recording mode with explicit streaming available for experiments. The current integration connects finalized local recordings to private R2 and durable job admission for a server-configured administrative test organization. That administrative path remains separate from customer sessions. A second trusted scheduling path now maps workspace Calendar events to their own recording generations; live capture remains unverified.

The product Worker and dashboard implement Google-only sign-up/login, default personal workspaces, shared workspace creation/switching, owner invitation links and ownership transfer, encrypted connector credentials, manual primary-Calendar synchronization, inherited summary configuration, meeting results, approved Linear exports and read-only MCP discovery, Google Docs export, and optional Slack link posting. Local tests cover these paths; real provider grants and external writes remain unverified.

## Still required for the product

- Real capture runtime proof and supported host-policy matrix.
- Live validation of workspace-scoped eligibility, scheduled dispatch, and tenant-correct admission. Chunked audio and scheduled mode propagation are locally tested; real sustained capture remains unverified.
- Production Google OAuth application verification and real account-grant acceptance tests; configured email delivery if invitations should be sent rather than copied.
- Calendar push watches and selected-calendar support. Primary full/delta synchronization and bounded polling now work locally independently of RSVP opt-in. Explicit per-meeting scheduling uses invitation/consent snapshots and revalidation. Real RSVP writes remain unverified.
- Private audio UI integration and full accessibility/GUI flow coverage. The authenticated streaming API supports legacy audio, chunk descriptors and single byte ranges. Authenticated Markdown/JSON/VTT/SRT notes downloads, paginated title search, and deletion/retention controls exist locally. Their new UI acceptance remains incomplete. Real browser admission and recording activation remain operator-assisted.
- Quotas, usage ledger, support controls, and launch checks. Local tests cover monthly limits for capture scheduling, assistant requests and pipeline inference, a failed-job retry list, and an audit trail; no real storage cleanup or hosted stop was exercised.
- Incremental uploads during capture and synthetic long-recording acceptance. Durable local finalization manifests and authenticated upload-only recovery are implemented. Native capture now records bounded WAV chunks and uploads a finalized manifest after an authorized stop; the Worker processes immutable per-chunk checkpoints. Strict native checks and local tests pass, but hosted long-capture acceptance remains open.
- The accepted optional live chat/Q&A assistant has persisted mode settings and an injectable safety runtime. Production AI/MCP adapters, transport, spoken context and UI integration remain in progress.

No local adapter or mocked provider check completes these items. Instabox and hosted Browser Run remain explored alternatives, not selected migrations. Existing capture infrastructure still targets Cloudflare Containers.

## Authorization boundaries

Code implementation is authorized. Account selection, billable provisioning, publishing a Worker, real meeting recording, and paid inference still require explicit authorization and appropriate participant permission. The reported Deepgram credit has not been checked against an account or used.
