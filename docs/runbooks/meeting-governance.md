# Meeting deletion and retention

## User deletion

Workspace owners/admins can request deletion of a meeting. The server checks current database membership and commits a permanent deletion tombstone before contacting capture or storage services. The meeting is hidden immediately, but the API reports cleanup pending until stop and artifact checks complete.

A cancelled schedule is not proof that recording has stopped. Cleanup uses the confirmed-stop callback and waits for active processing/upload leases. Remote-stop failure leaves a retryable stop-pending job and does not delete storage prematurely.

Artifacts are removed only under the validated canonical workspace/meeting prefix. A storage response containing a key outside that prefix fails the whole page before deletion. The worker observes an empty prefix before marking cleanup complete and rechecks tombstoned prefixes for late writes over the following twenty-four hours.

This is local platform deletion. Existing Google Docs, Slack messages, Linear issues, backups, and copies held by other people are not erased by this request.

## Retention

Defaults are seven days for raw audio and ninety days for results. Policies allow zero through 3650 days. Zero means eligible for deletion at the relevant completed-processing boundary, not deletion before transcription can read the recording.

Admission snapshots creation time and deadlines. Legacy rows with unknown creation time are not automatically expired. Raw-audio expiry removes only the canonical ready generation's audio; result expiry queues full meeting deletion. Active write claims delay cleanup.

Physical cleanup is bounded and retryable. A filesystem/storage failure must not be described as confirmed erasure. Failed local upload recordings remain a separate native retention concern.

## Library downloads

Authenticated members can search meeting titles and page through results without relying on the overview limit. Search treats wildcard characters literally. Downloads provide Markdown, JSON, VTT, and SRT only from the current ready generation, with safe filenames and authorization rechecked after private artifact reads. This is title search, not transcript full-text search.

## Deployment

Apply migrations through 0011 before enabling these APIs or cron workers. Migration 0011 adds first-completion history separately from the current deletion status. Producers and result publication must retain `deleted_meetings` checks even after content metadata is removed; removing tombstones can resurrect recordings through delayed delivery.
