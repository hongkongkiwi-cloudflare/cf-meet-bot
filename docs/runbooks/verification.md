# Phase 0 verification record

Date: 2026-11-13. Scope: new single-operator capture harness, not the planned SaaS.

## Deterministic checks

| Check | Observed result |
|---|---|
| Independent Rust policy baseline | 11 tests: two JSON tests passed, nine failed at deliberate policy skeleton panics |
| Independent Worker baseline | Eight tests failed at deliberate gateway stub exception |
| Rust check, all targets, locked dependencies | Passed |
| Clippy, all targets, warnings denied | Passed |
| Rust tests, all targets | 11 passed, zero failed |
| Worker TypeScript typecheck | Passed after correcting iterable library and byte-buffer types |
| Worker gateway tests | Ten passed, zero failed (eight independent contract cases plus two body-limit regressions) |
| Apple Containers linux/amd64 build | Passed |
| Container binary smoke | Non-root UID 10001; Chromium, FFmpeg with libpulse, PulseAudio available |
| Container service health | HTTP 200 with `{"status":"ok"}` |
| Sandboxed headless Chromium | Rendered `about:blank`; DBus warnings present |
| Virtual audio smoke | Sink reported s16le mono 16 kHz. Requested one/five-second captures produced 16,222/137,762 bytes instead of 32,000/160,000. Five-second run propagated pipeline errors and exited zero. Timing/continuity remains unverified |
| Wrangler deploy dry-run | Failed: Docker-compatible CLI required to build configured image |

Rust suites used two build jobs. An unrelated workspace's Cargo suite was discovered after these checks completed; no further concurrent heavy command was started while it remained active.

## Review

Writer configuration: OpenAI Sol for the native implementation and root Worker adapter; runtime model identity was not independently attested.

The configured GLM primary security reviewer failed with a provider weekly/monthly quota error. The native DeepSeek red-team fallback completed a read-only source review with no demonstrated blocking defect. The parent rejected initial stop/launch and gate-release findings after tracing the outer cancellation select and lazy cleanup. A synchronous cancellation window remains a low-risk limitation, not a proven audio leak; browser admission DOM evidence and actual runtime behavior still need live tests. This verdict does not establish production safety.

The advisory second opinion is incomplete. Gemini requested interactive authentication and was stopped without approval. Codex was tested through the configured HTTPS proxy; it returned a usage-limit error before reviewing code. Neither failure is a clean review.

## Runtime gaps

The local linux/amd64 image built and ran through Apple Containers. Its service health and sandboxed Chromium rendering passed, although Chromium emitted DBus warnings. No Cloudflare deployment, real Meet participation, paid Deepgram inference, or sustained audio-capture result has been established. Local image execution and Cloudflare typechecks do not prove Cloudflare runtime compatibility.

The browser evidence checks are conservative English DOM checks, not a Google-supported participant API. They are polled and are not instantaneous permission-revocation detection. The operator stop endpoint remains the explicit stop control.

Keep the feasibility milestone open until the live gates in [feasibility.md](feasibility.md) have evidence.
