# Capture feasibility

## Scope

This spike tests whether an explicitly admitted, visibly identified Google Meet guest can capture incoming audio from Cloudflare Containers. The default recording mode writes a private bounded WAV for delayed transcription. Explicit streaming mode sends audio directly to Deepgram. The operator controls admission manually. It does not implement autonomous Calendar joining, multi-tenancy, automatic uploads, or the customer web application.

No live Google Meet or Deepgram result is established by local policy tests. A successful Worker bundle does not prove container execution or WebRTC support.

## Safety prerequisites

Use a controlled meeting and obtain participant authorization before starting. The operator must confirm admission and recording permission separately. Browser checks must show an active call, the prescribed visible bot name, and disabled microphone and camera before audio starts. Missing or changed evidence stops capture.

Use the exact guest name `Transcription bot (recording with permission)`. The operator typing endpoint deliberately accepts only this name, not passwords or other account input. The browser is headless; screenshots and bounded click/type commands provide the admission interface. English UI labels are currently required.

Guest identities can be refused by Workspace policies. An invitation address cannot overcome this. Headless Chromium or its sandbox may also be incompatible with the runtime. These are unsupported configurations until proven, not reasons to disable safeguards.

## Local setup

Requirements: current Rust toolchain, Node 24 or later for native TypeScript tests, pnpm, and Linux Chromium/PulseAudio/FFmpeg for actual capture. macOS can run the Rust control server and pure tests but is not the target audio environment.

Configure secrets outside the repository:

```sh
export CAPTURE_AUTH_TOKEN="$(openssl rand -hex 32)"
export CAPTURE_MODE=recording
```

Never paste these values into committed files, URL query strings, screenshots, or logs. The control server defaults to `127.0.0.1:8080`. `CAPTURE_BIND` can change the bind address; use `0.0.0.0:8080` only inside an isolated container behind the authenticated Worker.

```sh
cargo run -p capture-agent
curl http://127.0.0.1:8080/health
curl -H "Authorization: Bearer $CAPTURE_AUTH_TOKEN" http://127.0.0.1:8080/status
```

The health endpoint establishes only that the process responds. It does not establish browser, audio, admission, or provider health.

## Controlled session

1. Create a test meeting with notified, consenting participants. Use its exact `https://meet.google.com/abc-defg-hij` form, replacing the example code with the real code. Queries, fragments, credentials, and other destinations are rejected.
2. POST `/start` with JSON `{"meet_url":"the actual validated URL","consent_acknowledged":true}` and the Bearer header. This starts browser setup, not recording.
3. GET `/screenshot` with authorization and save the PNG locally. It contains private meeting information.
4. POST `/operator-action` with `{"action":"click","x":100,"y":100}` using actual screenshot coordinates, or `{"action":"type","text":"Transcription bot (recording with permission)"}` for the guest name. Manually disable devices and request admission. Do not automate clicks around access restrictions.
5. Confirm participant permission/notice. POST `/activate` with `{"admitted_by_operator":true,"recording_permission_confirmed":true}`. Both browser evidence and these acknowledgements are required. Recording mode starts a local bounded WAV without a Deepgram connection. Streaming mode requires a successful Deepgram handshake. The `capturing` status does not prove usable audio; verify the finalized artifact or transcript against known spoken phrases.
6. Monitor `/status`. POST `/stop` to terminate and clean up. Removal, evidence loss, child failure, or the one-hour spike limit also stops the run. There is no automatic reconnect.

All endpoints except health require authorization. POST requests use `Content-Type: application/json`. The operator interface is a feasibility tool, not the planned customer web UI.

## Audio and privacy

Recording mode writes mono 16 kHz signed 16-bit PCM in a WAV container. Total file size is capped at 20 MiB to match the delayed pipeline, roughly eleven minutes at this format. It fails instead of silently truncating oversized recordings. Recordings are sensitive local files, not public downloads or durable R2 objects. Automatic ingestion remains unimplemented.

For the earlier streaming experiment, explicitly set `CAPTURE_MODE=streaming` and supply `DEEPGRAM_API_KEY` through the environment. That mode sends audio to `wss://api.deepgram.com/v1/listen`, using Nova-3 and `mip_opt_out=true`, and does not write a raw recording. The key goes only in the provider authorization header.

Provider responses are saved as sensitive NDJSON under `transcripts/`, or `CAPTURE_OUTPUT_DIR`. Interim hypotheses must not be mistaken for final transcript segments. The directory is git-ignored. Cloudflare container disk is ephemeral; this output is not durable production retention. Preserve only authorized test artifacts and remove them after evaluation.

Direct Deepgram inference is now an explicitly allowed exception to the original all-Cloudflare inference boundary. Capture and the application still target Cloudflare. Summaries remain planned on Workers AI.

Published direct Nova-3 streaming base rates researched for this spike are $0.0077/minute monolingual and $0.0092/minute multilingual, approximately $0.462 and $0.552 per audio hour. These are not verified opted-out contract prices. Diarization costs extra and is not enabled by default. Workers AI Whisper windows are much cheaper, about $0.03/audio hour at the researched rates, but are not equivalent live WebSocket streaming. Verify current pricing, privacy terms, and account settings before live use.

## Cloudflare deployment boundary

`workers/orchestrator/` contains a single-operator adapter, not a tenant-aware API. It uses one fixed Durable Object identity to avoid unbounded caller-selected container creation. Protect its control token as an administrative credential.

Before deployment:
- Obtain explicit authorization for the target account, resource names, spend, and public Worker endpoint.
- Confirm current Containers availability and account quotas.
- Build the image for `linux/amd64` and verify browser sandbox/audio startup.
- Supply `CAPTURE_AUTH_TOKEN` as a Worker secret. `DEEPGRAM_API_KEY` is needed only for explicit streaming mode and must also be a secret.
- Validate the configuration with the installed Wrangler version.
- Keep CDP and native operator ports inaccessible except through authenticated control routes.

No deployment, account resource creation, live meeting join, or paid inference is implied by installing dependencies or running tests.

## Local verification observed

- Rust check and Clippy with warnings denied passed. All 11 independent policy tests passed after their failing-first qualification.
- Worker TypeScript typecheck passed. All eight independent gateway tests passed after their failing-first qualification, along with two additional body-limit regressions.
- Wrangler dry-run did not complete: it requires a Docker-compatible CLI to build the configured image, but this machine uses Apple Containers. No Docker installation or alternative runtime was introduced.
- Apple Containers built and ran the linux/amd64 image. The non-root Rust service returned HTTP 200 health; sandboxed Chromium rendered `about:blank` with DBus warnings. No real meeting or Deepgram inference was attempted.

The local image can be built with `container build --platform linux/amd64 --cpus 2 --memory 3G -t cf-meet-bot-capture:local -f containers/meet/Dockerfile .`. Evaluate the supported prebuilt-registry-image path before deployment. Do not claim that setting `WRANGLER_DOCKER_BIN=container` makes the two CLIs compatible without testing it.

## Required evidence before continuing

| Gate | Required observation |
|---|---|
| Browser | Starts in actual Cloudflare Container with sandbox enabled |
| Admission | Guest name visible; accepted/rejected/restricted cases behave correctly |
| Devices | Microphone/camera disabled; uncertain DOM evidence refuses activation |
| Audio | Known spoken phrases yield nonempty final text, no pre-activation audio |
| Networking | Sustained actual Meet media flow from Cloudflare |
| Stop/removal | Audio stream ends and child processes clean up |
| Failure | Browser/provider/network termination produces explicit failure, not silent success |
| Concurrency | Duplicate starts cannot create two capture runs |
| Duration | One-hour spike works before extending to the planned two-hour pilot |
| Privacy | No raw audio/secrets in logs; output access and cleanup verified |
| Economics | Actual resource usage/provider charges recorded separately from estimates |

The live-capture milestone remains incomplete until these gates have evidence. Independent local product work may continue, but a Cloudflare or host-policy failure must be reported and constraints reassessed before claiming capture readiness.

## Sources

- https://developers.cloudflare.com/containers/
- https://developers.cloudflare.com/containers/api/durable-object-container/
- https://developers.google.com/workspace/meet?hl=en
- https://developers.deepgram.com/reference/speech-to-text/listen-streaming
- https://developers.deepgram.com/docs/audio-keep-alive
- https://deepgram.com/pricing
- https://developers.deepgram.com/docs/the-deepgram-model-improvement-partnership-program
