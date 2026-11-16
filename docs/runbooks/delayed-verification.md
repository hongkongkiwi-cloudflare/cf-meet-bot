# Delayed processing verification

Date: 2026-11-14. Scope: `workers/pipeline/` and updated product documentation, not the complete assistant.

## Executable checks

- Independent baseline: eleven orchestration tests failed against the deliberate skeleton; TypeScript check passed. Tests frozen before implementation.
- Initial implementation test run: failed because Node 24 strip-only TypeScript does not support parameter-property constructors. Replaced those constructors in source; no frozen tests were changed.
- Final typecheck: passed.
- Final tests after classified review fixes: twenty-two passed, zero failed or skipped. Eleven independent orchestration cases, five provider/storage/health cases, six actual SQLite repository/queue/identifier cases.
- Final Wrangler dry-run build: passed, 19.39 KiB upload and 5.45 KiB gzip. No deployment or provisioning occurred.
- Existing capture orchestrator typecheck and ten gateway/body-limit tests passed as regression checks.
- No lint script exists for this package; lint was not run.

## Coverage

Tests exercise tenant key isolation, malformed inputs, generation/tombstone fences, busy/completed jobs, transcript checkpoint reuse, provider/storage failures, invalid summary citations, deletion races, immutable R2 conflicts, actual SQLite claim expiry/CAS/release, and provider request/response shapes.

Mocked Deepgram/Workers AI and an in-memory SQLite adapter do not prove Cloudflare D1/R2/Queue runtime or actual inference behavior. No provider credit was spent. No account credit balance was inspected.

## Review status

Writer configuration: OpenAI Sol through the coupled implementation role; runtime identity not independently attested. The configured GLM primary reviewer could not run because of quota exhaustion. A native DeepSeek security-review fallback completed source tracing.

Parent classification:
- Valid limitation: audio within the byte cap can still exceed the smaller summary budget. The job can exhaust retries into the DLQ and remain transcribed. Remediation adds a content-free exhausted-job ledger; hierarchical processing and the customer failure/retry workflow remain required.
- Accepted bounded limitation: an orphaned immutable summary can conflict with regenerated output. Retry may require a new generation; no overwrite is permitted. Semantic JSON comparison or temperature zero would not establish artifact identity or solve every race.
- Valid observability gap, remediated: the production D1 adapter now rejects corrupt canonical artifact references instead of acknowledging them as stale. Exhausted valid jobs write generic failure metadata, without provider error strings or private content. Deleted, superseded, and ready records cannot create new failure entries. Producer validation and a customer audit workflow remain required.

The reviewer traced SQL fencing, immutability, secret handling, and HTTP exposure without a demonstrated bypass. The three limitations above mean the package is not production-ready; they are not evidence of a completed product gate.

The advisory second opinion is incomplete. The configured proxied Codex probe returned a usage-limit error before review. This is not a clean review result.

## Remaining product gaps

Capture still streams through the old experiment; it does not upload recordings to this pipeline. OAuth, Calendar scheduling, customer authentication, tenant-authorized uploads/downloads, UI, long-meeting segmentation/synthesis, retention cleanup, usage accounting, and deployment remain unfinished. See [product status](product-status.md).
