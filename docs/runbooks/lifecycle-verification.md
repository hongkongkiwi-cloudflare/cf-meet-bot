# Lifecycle and processing recovery verification

## Executable evidence

- Independent Calendar lifecycle baseline: nine tests, eight intended stub failures and one rejection guard. Tests froze before implementation.
- Independent long-summary baseline: six intended failures against a deliberate stub. Tests froze before implementation.
- Artifact publication recovery was reproduced before repair: a canonical orphan transcript/summary with missing D1 publication attempted to reread missing audio and failed. Repair reuses validated private artifacts under the current claim.
- Final app typecheck and 106 tests passed, including the original Calendar upcoming tests.
- Final pipeline typecheck and 54 tests passed, including 1,000-segment bounded summaries, Unicode byte budgets, orphan recovery, and invalid-evidence rejection.
- Meeting-link helper tests: two passed. The frontend production build passed.
- App and pipeline dry-run bundles passed. No deployment or resource creation occurred.

## Classified review findings

A scoped source review accepted the self-RSVP, tenant, claim, and artifact-validation boundaries, but found three robustness gaps. Parent verified and fixed the malformed active event aborting an entire sync and settings-legal prompts exhausting the whole summary budget. A definitive OAuth HTTP 429 now releases the matching refresh claim with a cooldown; ambiguous rotating-token exchanges still require reconnect rather than unsafe replay.

The fixes were verified by tests rather than another whole-change review round. A real Google callback/RSVP, audio capture, provider inference, and Cloudflare runtime remain unverified.

## Behavior boundaries

Missing-link invitations remain nonjoinable but can receive a self-RSVP when the owner explicitly enables automation and grants event-write scope. Cancelled or declined invitations are not accepted. Sparse cancellation updates known event identities before timestamp validation; recurring aliases preserve rescheduled occurrence identity. Missing moving-window events are retained as out of window rather than falsely cancelled.

Long-summary processing merges grounded section results deterministically; it is not semantic cross-section synthesis or proof of factual entailment. Oversized individual segments still fail visibly. The native audio and upload contract remains bounded at 20 MiB until segmented recording/manifest work is completed.
