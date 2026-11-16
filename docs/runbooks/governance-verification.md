# Governance and library verification

## Recovery from interruption

The runtime exited while the deletion and library agents were active. Their old tasks could not report completion. The saved files were inspected first: both modules were throwing stubs and migration 0010 existed. No unfinished body was assumed complete. Replacement bounded agents resumed from those files.

## Tests and builds

Root-authored boundary tests qualified against each stub before implementation. Library tests then passed nine cases; governance tests passed nine. Producer-fence integration tests exercised deletion after metadata cleanup, scoped/legacy admission rejection, retention snapshots, processing claims, and suppressed outbox sends.

Final combined checks observed: app typecheck and 125 tests passed; pipeline typecheck and 57 tests passed. Frontend production build and app/pipeline dry-run bundles passed. `actionlint` accepted the new verify workflow. No CI run on a forge occurred; no commit, push, deployment, provider call, or actual storage deletion was performed.

## Behavior

Deletion tombstones commit before remote stop/storage work. Confirmed-stop status is separate from a cancelled database row. Cleanup waits for active write leases, validates every returned object prefix, retries failures, and rechecks late objects over twenty-four hours. Membership and current-generation checks protect title search, pagination, and Markdown/JSON/VTT/SRT downloads.

The UI reports hidden/cleanup pending after a deletion request and provides a manual cleanup-status check. It does not claim completion from HTTP 202. Failed cancellation reports unconfirmed termination and offers retry/status controls.

## Review outcome and limits

Independent scoped privacy/security review completed. Source verification accepted retention-ledger recovery and late-export identity-loss defects, plus loss of first-deletion history. Independent fail-first tests reproduced four governance failures (one adjacent guard passed) and four export failures (four adjacent guards passed). Repairs passed app typecheck and all 138 app tests, plus pipeline typecheck and all 57 pipeline tests. The app Worker dry-run bundle passed. The scoped export-fix re-review resolved the accepted defect with no new blocking findings. Known gaps remain: a D1 failure during the fallback identity write can still lose the locator, and the new lease-recovery tests cover Docs/Linear rather than Slack. The suspected never-started cancellation wedge was withdrawn after tracing the runner's durable cancellation and container-destruction protocol. Expiry alone is not stop confirmation.

Rendered acceptance of the new library/retention/deletion controls has not yet been completed. A synthetic preview opened with a workspace-loading error; subsequent official browser controlled/user tab lists were empty, while the local overview endpoint returned valid fixture JSON. Both preview servers were stopped rather than repeating duplicate-tab attempts. A later preview retained its tab and loaded the meeting list, but settings navigation repeatedly timed out and a viewport screenshot also timed out. No image was available for visual judging. This is not a passed UI check. Downloads currently require both a ready transcript and summary. Search covers titles only, not full transcript text. Platform deletion does not erase previously exported Google Docs, Slack messages, Linear issues, backups, or recipients' copies. Explicit platform deletion intentionally scrubs external-copy locators from local metadata.
