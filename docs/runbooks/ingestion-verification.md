# Connected ingestion verification

## Scope

The capture agent now has automatic finalized-WAV upload code. The pipeline has capability-protected ingestion, private R2 writes, atomic D1 admission, a durable processing outbox, and scheduled queue recovery. This is an administrator-controlled test organization, not tenant sign-in or verified live Meet capture.

## Checks observed

- Native uploader baseline: three independently authored tests failed against the fail-closed skeleton. An earlier run was blocked by a temporarily incomplete App initializer and was not counted as qualification.
- Worker ingestion baseline: ten independent tests failed at the throwing skeleton, with successful typecheck.
- Native final check and Clippy passed after review fixes. Rust tests: thirty-four passed, zero failed, including successful-upload cleanup and alternate loopback URL canonicalization regression checks.
- Pipeline final typecheck passed after review fixes. Tests: forty-two passed, zero failed or skipped, including expiry during request reads and claim acquisition.
- Actual SQLite tests cover transactional rollback at every D1 batch step, pinned checksums/lease replacement, stale/deletion/expiry fences, queue-send failure and crash replay, scheduled recovery after token expiry, and a private upload through processing-ready using mocked inference.
- Final pipeline Wrangler dry-run passed: 36.83 KiB upload, 9.08 KiB gzip. This did not deploy or create resources.
- Capture orchestrator typecheck passed; fourteen tests passed.

Two test-author corrections preserved rejection requirements: the administrative fixture was extended to satisfy the required credential length, and a WAV mutation that assigned an already-zero byte was changed to actually corrupt it. A guard now verifies every invalid fixture differs from the valid WAV. These corrections did not weaken assertions or change production behavior.

Frozen ingestion-test SHA-256: `3c13bccafc9cb431aedba2264e6e87254e557a5e184c214feac03a4f9a54484a`.

Frozen native upload-test SHA-256: `eec562914b488d5174ac6744fce259d3e84c84a66b9456e7a05d494a0d5f8aa1`.

## Review and runtime gaps

Independent DeepSeek security review completed with no demonstrated exploitable security defect. Writers were configured OpenAI Sol; runtime identity was not independently attested. Parent classified the short upload-body deadline and successful-upload local retention as valid availability/privacy improvements, and the expiry status race as a small correctness fix. The alternate-IP bypass hypothesis was a false positive: the URL parser canonicalizes the tested alternate loopback forms before the existing rejection check. Native and backend remediation checks passed. These nonblocking corrections were verified with checks rather than another whole-change review round.

The bridge remains admin-controlled. Passing capability, transaction, and recovery tests does not establish Google Meet compatibility or a customer authentication system.

The actual Cloudflare D1/R2/Queue runtime, public-route setup, current container image, Google Meet admission/media flow, and live Deepgram/Workers AI calls have not been tested. No resources were provisioned, no meeting was joined, and no provider credit was spent. An unanswered deployment question did not authorize those actions.

See [live capture acceptance](live-capture-checklist.md) for the controlled test needed to verify real capture, and [capture ingestion](capture-ingestion.md) for configuration and recovery behavior.
