# Remaining implementation status

The user authorized this session to own remaining implementation locally. No deployment, real Google RSVP, recording, provider credit use, external export, commit, or push is authorized by that scope.

## Current work

Calendar lifecycle now has cancellation-first normalization, recurring occurrence aliases, no-link nonjoinability, and owner-opted-in self-RSVP with explicit event-write scope. Processing supports bounded long-transcript sections and recovery of validated immutable transcript/summary artifacts before repeating inference. Library title search, keyset pagination, Markdown/JSON/VTT/SRT downloads, deletion requests, retention controls, and honest pending-stop status are implemented locally. App 125 tests and pipeline 57 tests passed before the latest review. Dashboard production build and app/pipeline dry-run bundles passed; the verify workflow passed local actionlint but has not run on a forge.

The scoped governance review found retention-finalization recovery and late external-export identity-loss defects. Independent fail-first regressions reproduced both; repairs now pass app typecheck and 138 tests, pipeline typecheck and 57 tests, and the app dry-run bundle. The scoped export-fix re-review found no new blocking defect. Failed late deletion reconciliation still reports cleanup pending; migration 0011 preserves first-completion history separately. Rendered acceptance of the new library/governance controls remains incomplete because the preview browser lost tab continuity.

The latest connected app check passed 400 tests with typecheck. The primary privacy review found lifecycle gaps in assistant quota reservation, ambiguous-start reconciliation, and local spool recovery; independent regressions reproduced them and repairs passed. The dashboard builds with the new assistant, revisions, operations and reconciliation controls. These results do not close the backlog below.

## Still open

- Long-meeting recovery: segmented native recording and sequential chunk upload are wired into normal-stop capture. The Worker accepts immutable manifests and processes chunk checkpoints. Strict native Clippy and 59 Rust tests passed after finalized local manifests and authenticated upload-only recovery were added. Incremental upload while recording and synthetic two-hour acceptance remain unfinished. These local checks do not prove hosted Meet compatibility.
- Rendered and interactive acceptance of confirmed-cancellation, library, deletion, and retention controls. Pending stops are now distinguished from confirmed termination in the API and UI.
- Calendar watch renewal and selected calendars. Primary Calendar full/delta cursor synchronization, bounded pagination, 410 recovery, cancellation and reconnect fencing now pass local tests and run through bounded background polling. Large collections above the current page bound still fail visibly.
- Full-text search and broader external readback support. Operator readback now verifies matching Google Docs content without replaying writes; Linear legacy evidence and Slack scopes remain insufficient and return unknown. Transcript text/speaker editing, immutable note revisions, explicit summary regeneration, revision-bound external approval, and current-revision notes downloads now pass local tests. Their new interface still needs rendered acceptance.
- Governance rendered acceptance and consent/audit coverage. The native spool has fail-closed admission limits and explicit authenticated discard of validated finalized runs; it does not automatically evict recordings. Backend recovery repairs passed local checks; user-facing deletion and retention are not yet accepted end to end.
- Native meeting chat and spoken context. Private web questions now connect persisted settings, Workers AI, approved read-only Linear MCP tools, D1 event deduplication, and private recording context. The new UI builds, but rendered acceptance and real provider interoperability are unverified. Notes-off propagates to the native audio gate; both-disabled scheduling is rejected.
- Complete quota enforcement across capture and inference. Atomic monthly usage reservations, limits, metadata audit records, and workspace health APIs pass local tests; only some entry points currently reserve usage. Concurrency beyond one pilot capture, DLQ tooling, and deployment acceptance remain open.
- Actual hosted Meet/OAuth/provider acceptance, blocked by local-only authorization and missing operational credentials/controlled meeting.

Do not mark this entire list done after a bounded increment. Each claimed behavior needs executable evidence, and live-only gates remain explicitly incomplete.
