# Live capture acceptance

## Current boundary

The code has a real Chromium/PulseAudio/FFmpeg capture implementation, not a simulated meeting source. Its compatibility with Google Meet on the actual hosting runtime has not been established. Implemented control code and synthetic WAV/HTTP tests cannot replace a real admission/audio test.

No live test was authorized by an unanswered deployment question. Continue local implementation without creating resources, joining meetings, or spending inference credit.

## Required authorized inputs

- Selected Cloudflare account and approval for prefixed development resources and expected spend.
- A pipeline hostname and configured secrets/bindings.
- A controlled Meet URL from the operator, with host cooperation and participant recording permission.
- A decision on a supported host policy and guest admission. Do not supply credentials or bypass restricted admission.

## Acceptance sequence

1. Build the current linux/amd64 image, recording exact versions and digest.
2. Deploy the private test pipeline and administrative capture control, verifying credentials are neither logged nor embedded in images.
3. Start the bot visibly, manually request admission, verify microphone/camera off, and activate only after the permission gate.
4. Speak a known short consented test passage. Check nonzero audio content, continuity, and sample-derived duration.
5. Stop normally and confirm finalized recording plus accepted upload. Verify private R2 object, D1 attempt/job/outbox, and queue message.
6. Confirm Deepgram final transcript contains the known passage and the summary cites valid transcript segments.
7. Exercise rejection/removal, disconnect, oversized recording, upload interruption/replay, queue-send failure and scheduled recovery.
8. Verify deletion/cleanup and inspect logs for private content and credentials.

A failure must remain visible at its actual stage. Successful upload is not successful transcription; successful transcription is not complete capture of a meeting. Record unsupported host configurations rather than working around their access policies.
