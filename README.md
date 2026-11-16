# Cloudflare Meet transcription

Google Meet assistant under development. The repository contains an operator-assisted capture experiment and a delayed-processing package. It is not a production meeting assistant.

## Status

The repository contains a Rust capture supervisor, container image definition, authenticated Cloudflare control adapter, and independent safety tests. Real Google Meet admission, container audio routing, sustained WebRTC connectivity, and live Deepgram transcription have not been verified. No Cloudflare resources have been provisioned.

Automatic finalized-recording upload and durable processing admission are implemented for an administrator-controlled test organization. The product app now includes Google-only accounts, personal/shared workspaces, owner invitations and transfers, manual Calendar sync, summary settings, Linear approvals/MCP, and Google Docs/optional Slack export. These have local tests and a web UI, but real provider grants and a hosted meeting-to-results run have not been verified. The dashboard detects upcoming timed Google Meet events from the connected primary calendar after manual sync, with a configurable 1-90 day window and in-app reminders (0-60 minutes before, visible only while the page is open). Cancelled, self-declined, all-day and non-Meet events are excluded from the upcoming list. Detection alone does not join or record meetings. Configure-holders can now explicitly schedule eligible invited meetings; a minute cron starts their browser through a tenant-scoped run mapping. Host admission and recording activation still require operator assistance. See [scheduled capture](docs/runbooks/scheduled-capture.md).

## Architecture

- Rust capture supervisor controls Chromium through its loopback DevTools endpoint.
- PulseAudio provides a virtual output sink. FFmpeg produces mono PCM.
- The default recording mode produces a private bounded WAV for delayed processing. Explicit streaming mode sends audio to Deepgram over a WebSocket instead.
- Local recordings and transcripts contain sensitive meeting content. They are not durable Cloudflare storage and must not be treated as retained production results.
- A Cloudflare Worker adapter controls the container through authenticated routes.
- With a configured ingestion origin and separate administrative credential, completed recordings upload automatically to private R2, admit a D1 job/outbox, and enter delayed processing.
- `workers/pipeline/` processes private audio through prerecorded Deepgram and Workers AI. See [capture ingestion](docs/runbooks/capture-ingestion.md) and [delayed processing](docs/runbooks/delayed-processing.md) for setup and limits.

Browser admission is operator-assisted for the spike. The bot must be visibly identified, admitted, and authorized before recording or streaming starts. Invitation, admission, and permission to record are separate conditions.

## Product app

`apps/web/` is the dashboard; `workers/app/` serves it and authenticated APIs against the shared D1/R2 resources. Build the dashboard before the app Worker dry-run. Configure real OAuth applications and secrets before deployment; no password or alternate account-login provider exists.

See [workspaces](docs/runbooks/workspaces.md), [account integrations](docs/runbooks/product-integrations.md), [Linear MCP](docs/runbooks/linear-mcp.md), and [notes sharing](docs/runbooks/notes-sharing.md). Invitation links are copyable; no email delivery service is configured. External exports require explicit approval and unknown outcomes require reconciliation.

## Boundaries

Only use controlled meetings with participant authorization. Do not use this harness to bypass admission controls, account restrictions, or recording consent. A bot email address does not create an authenticated Google account.

Google's current Meet documentation says the Meet Media API preview is discontinued. The spike uses browser participation rather than that API. Browser compatibility and platform-policy review remain launch gates.

See [the feasibility procedure](docs/runbooks/feasibility.md) for capture setup, [capture verification](docs/runbooks/verification.md), [delayed-processing verification](docs/runbooks/delayed-verification.md), and [product status](docs/runbooks/product-status.md). The [delivery plan](docs/plans/2026-11-13-meet-bot.md) describes the remaining product work.
