# Local delayed recording mode

## Purpose

Recording mode produces the WAV expected by the prerecorded Deepgram pipeline. Without ingestion configuration it remains local. With the configured ingestion origin and separate registration credential, successful finalized recordings upload automatically through the [private capture bridge](capture-ingestion.md). It does not provide customer tenant identity or Calendar authorization.

`CAPTURE_MODE=recording` is the default. `CAPTURE_MODE=streaming` explicitly selects the earlier direct Deepgram experiment. Unknown modes fail startup. The Cloudflare control adapter uses the same default and does not inject a Deepgram key into recording-mode containers.

Both modes retain the existing admission, visible-name, permission, disabled-device, and periodic browser-evidence checks. Local tests do not establish that those DOM checks work with actual Google Meet.

## Recording artifact

The recorder consumes raw signed little-endian 16-bit mono PCM at 16 kHz. Production recording now writes independently decodable WAV chunks, each bounded at 20 MiB including its 44-byte header, with original sample offsets. The total PCM bound is three hours. The legacy single-WAV helper remains for compatibility tests. Upload currently starts after an authorized normal stop; uploading during capture remains unfinished.

The destination is created exclusively with mode 0600. Existing files are not overwritten. Empty input, odd-byte EOF, reader errors, or oversized input fail and remove the partial recording. A normal cancellation finalizes complete samples already received; an incomplete final sample byte is discarded. Duration is derived from sample bytes, not wall time.

A successful operator stop retains `phase: recorded`, the run UUID, and PCM-byte/duration metadata in authenticated status. Chunks are private files under `CAPTURE_OUTPUT_DIR/<run UUID>/`; status does not expose filesystem paths. A validated `finalized.json` marker is installed only after the normal-stop safety checks. Authenticated `POST /resume-upload` accepts that run UUID and performs upload recovery without launching a browser. Authenticated `POST /discard-recording` requires the UUID and `confirm: true`, rejects any active capture/upload, and removes only validated finalized evidence. Starting a new run clears the previous status metadata, not the retained file. `recorded` means the captured samples were finalized, not that the entire scheduled meeting was captured. Avoid concurrent activate/stop calls: activation can return an incomplete-operation response while stop finalizes a very short recording; inspect status and duration before using it. SIGTERM/shutdown does not count as an operator stop and must discard the current recording.

A finalized local WAV remains sensitive data on ephemeral storage. Upload is disabled unless ingestion is configured; there is no public download route. An accepted configured upload admits delayed processing and may consume provider credit on the deployed queue. Keep the directory private and delete authorized test artifacts after evaluation.

## Stop and failure

Only a successful normal operator stop can produce the completed recording status. Evidence loss, native-process failure, recorder failure, or finalization timeout must remain failed and cannot publish a completed artifact. Deletion is best effort at the filesystem boundary; failed cleanup or forced process termination can leave a sensitive local file. Do not ingest files based only on extension or existence. Production retention reconciliation and cleanup-error reporting remain required.

Per-chunk and total bounds fail visibly rather than silently truncating a successful meeting. The spool admits a new recording only if its reservation fits the 512 MiB total cap; it never evicts earlier recordings automatically. Actual sustained long-capture continuity and crash behavior remain unverified.

## Ingestion boundary

The administrator-controlled bridge now implements attempt-scoped upload capabilities, immutable private R2 writes, atomic job/outbox admission, and scheduled queue recovery. Customer tenant identity, Calendar eligibility, and retention/deletion reconciliation remain required before a multi-tenant launch. The administrative capture token is not a tenant identity.

Real capture and Cloudflare runtime still need separately authorized controlled tests. No recording-mode build or synthetic PCM test authorizes participation in a real meeting.
