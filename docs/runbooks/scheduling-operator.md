# Scheduled bot operator controls

## Purpose

A scheduled browser is not an admitted or recording participant. Configure-authorized workspace users can inspect its state and manually complete admission through meeting-scoped controls. The backend resolves the run identity; the browser cannot select arbitrary runs, organizations, object keys, or runner URLs.

## Controls

- Refresh status returns native lifecycle and upload state.
- Refresh screenshot retrieves an authenticated PNG. The image may contain private meeting data and must not be embedded in a public URL.
- Clicking the screenshot sends bounded browser coordinates, not JavaScript.
- The name-entry control types only `Transcription bot (recording with permission)`.
- Activation requires separate admission and recording-permission acknowledgements. Native browser evidence and disabled-device checks still decide whether audio can start.
- Finish performs ordinary operator stop, finalizes valid audio, and may upload it.
- Cancel invalidates admission and invokes scheduled discard stop; it must not be confused with finish/upload.

Status and screenshot controls must not restart a terminated container. Scheduled startup is guarded durably by the runner's per-run Durable Object and by the schedule claim. The native process also rejects consumed scheduled IDs, but its in-memory replay set alone is not a durable guarantee across restarts.

## Limits

The UI does not fabricate a Meet screenshot when the browser is unavailable. Synthetic preview fixtures explicitly return unavailable for live browser operations. Those fixtures do not prove admission or recording behavior.

A failed stop remains a recovery task. Invalidating upload capability prevents publication but does not establish that a remote browser has stopped. Operators must inspect status and pending-stop diagnostics before declaring capture terminated.
