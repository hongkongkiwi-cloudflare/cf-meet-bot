# Recording-mode increment

## Context

The accepted product default is delayed Deepgram transcription. The earlier capture agent streams directly and therefore cannot produce the WAV artifact expected by the private processing pipeline. Add bounded local recording first, without inventing a tenant identity or public upload route.

## Scope

- Default recording mode, explicit legacy streaming mode, strict configuration validation.
- Existing consent, admission, name, devices-off, and monitoring gates unchanged.
- WAV output: 16 kHz mono signed 16-bit little-endian, standard header, maximum total 20 MiB.
- Private exclusive file creation, bounded buffers, sample-derived duration, error cleanup.
- Normal operator stop may finalize; evidence loss, process failure, shutdown, overflow, and finalization failure cannot publish a completed artifact.
- Status reports mode and completed metadata without exposing filesystem paths.
- Cloudflare adapter does not require or inject a Deepgram credential in recording mode.

## Verification

Independent failing-first tests pin header bytes, duration, permissions, cancellation, EOF/sample alignment, total-size boundaries, read failures, and existing-file preservation. Binary tests cover configuration/status/stop/finalization. Existing streaming gates and Worker route tests remain regression checks. Serialize compilation and suites with other machine work.

## Not completed by this increment

R2 uploads, tenant authorization, job admission, long-call segmentation, Calendar scheduling, customer UI, live Meet compatibility, Cloudflare deployment, and real inference. Local WAVs remain private ephemeral artifacts; do not label them durable product recordings.
