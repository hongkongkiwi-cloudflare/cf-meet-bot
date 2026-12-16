# cf-meet-bot

Cloudflare-hosted meeting bot for Google Meet. It joins authorized meetings as a visible guest, records the audio, transcribes it, summarizes notes and action items, and helps the team follow up.

Repository: <https://github.com/hongkongkiwi-cloudflare/cf-meet-bot>

Local-only development: no deployment, publication, real provider grants, or live Meet capture without separate authorization.

## What works locally

- Rust capture supervisor (`crates/capture-agent`) with Rust tests. It drives Chromium through its loopback DevTools endpoint, uses PulseAudio and FFmpeg, and writes bounded private WAV chunks or streams audio to Deepgram.
- Cloudflare Workers: `workers/orchestrator` runs the capture container, `workers/pipeline` transcribes with Deepgram and summarizes with Workers AI, and `workers/app` serves the product API and the dashboard from `apps/web`.
- Scheduled capture: a minute cron dispatches due Calendar events to a tenant-scoped run. The bot browser opens the Meet URL; host admission and recording activation stay operator-assisted by design.
- Transcription and notes: Deepgram Nova-3 prerecorded transcription with speaker labels when present, Workers AI summaries with decisions and actions tied to transcript segment IDs, transcript editing, immutable note revisions, and regeneration.
- Follow-ups: approved Linear issue export, Google Docs note export, optional Slack link post, Markdown/JSON/VTT/SRT downloads, and an authorized retry for jobs that exhausted processing attempts.
- Product controls: Google sign-in, personal and shared workspaces, invitations and ownership transfer, manual primary-Calendar sync, upcoming Meet detection, summary defaults and meeting overrides, retention and deletion, monthly usage limits enforced before capture scheduling and paid inference, a workspace failed-job list with retry, an audit trail for sensitive actions, export reconciliation, and a private web assistant backed by approved read-only Linear MCP tools.

## Not yet verified live

Real Google Meet admission, container audio routing, sustained WebRTC connectivity, Cloudflare execution, and live Deepgram/Workers AI calls have not been exercised. The repository has local tests, Worker dry-run builds, and an image smoke check only. No live meeting result is implied by local checks.

## Architecture

- `crates/capture-agent/`: capture supervisor, safety policy, segmented recording, chunk upload spool, chat DOM reader, and CLI/HTTP operator APIs.
- `containers/meet/`: Chromium, PulseAudio, FFmpeg, and the capture agent in one image.
- `workers/orchestrator/`: authenticated gateway and one Durable Object container per capture run.
- `workers/pipeline/`: capture ingestion, chunked manifests, private R2 storage, D1 job state, Deepgram transcription, and Workers AI summaries.
- `workers/app/`: sessions, OAuth, Calendar sync, scheduling, workspace controls, notes, exports, revisions, governance, operations, and the assistant bridge.
- `workers/pipeline/migrations/`: shared D1 migrations used by both app and pipeline.
- `apps/web/`: React dashboard built as static assets.

Browser admission is operator-assisted. The bot must be visibly identified, admitted, and authorized before recording starts. Invitation, admission, and permission to record are separate conditions. A bot email address does not create an authenticated Google account.

## Local development

Requirements: current Rust toolchain, Node 24 or later, and pnpm. Chromium, PulseAudio, and FFmpeg are needed only for real capture on Linux.

Install JavaScript dependencies without lifecycle scripts:

```sh
pnpm --dir workers/app install --frozen-lockfile --ignore-scripts
pnpm --dir workers/pipeline install --frozen-lockfile --ignore-scripts
pnpm --dir workers/orchestrator install --frozen-lockfile --ignore-scripts
pnpm --dir apps/web install --frozen-lockfile --ignore-scripts
```

Run the verification gate serially:

```sh
cargo fmt --all -- --check
cargo check --locked --all-targets
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
pnpm --dir workers/app run typecheck && pnpm --dir workers/app test
pnpm --dir workers/pipeline run typecheck && pnpm --dir workers/pipeline test
pnpm --dir workers/orchestrator run typecheck && pnpm --dir workers/orchestrator test
pnpm --dir apps/web run build
pnpm --dir workers/app run build
pnpm --dir workers/pipeline run build
```

Secrets are never committed. Configure them through Worker secrets or private process environments, for example `CAPTURE_AUTH_TOKEN`, `SCHEDULER_TOKEN`, `INGEST_ADMIN_TOKEN`, `INGEST_SIGNING_KEY`, `INGEST_SCHEDULER_TOKEN`, `DEEPGRAM_API_KEY`, `TOKEN_ENCRYPTION_KEY`, and provider OAuth client IDs/secrets. The existing Wrangler configs use the deployed `cmt-dev-*` resource names so the configured bindings continue to resolve; change them only with new provisioned resources.

## Runbooks

- [Feasibility and local capture](docs/runbooks/feasibility.md)
- [Capture ingestion](docs/runbooks/capture-ingestion.md)
- [Delayed processing](docs/runbooks/delayed-processing.md)
- [Scheduled capture](docs/runbooks/scheduled-capture.md) and [deployment configuration](docs/runbooks/scheduling-deployment.md)
- [Product dashboard and integrations](docs/runbooks/product-integrations.md), [workspaces](docs/runbooks/workspaces.md), [Linear MCP](docs/runbooks/linear-mcp.md), [notes sharing](docs/runbooks/notes-sharing.md)
- [Meeting governance](docs/runbooks/meeting-governance.md), [product status](docs/runbooks/product-status.md)
- [Live capture acceptance checklist](docs/runbooks/live-capture-checklist.md)
- [Delivery plan](docs/plans/2026-11-13-meet-bot.md)

## Boundaries

Only use controlled meetings with participant authorization. Do not use this harness to bypass admission controls, account restrictions, or recording consent. Google's current Meet documentation says the Meet Media API preview is discontinued, so the bot participates through a visible browser guest instead of that API. Browser compatibility and platform-policy review remain launch gates.
