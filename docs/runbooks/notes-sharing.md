# Google Docs and Slack notes export

## Behavior

Google is the only account sign-up/login provider. Google Drive and Slack are optional workspace connectors, not alternate login methods.

A user explicitly saves a ready meeting generation to Google Docs. The application creates the document in the connected account's Drive, then inserts formatted meeting notes. The initial implementation saves to Drive without a folder selector. It does not broaden document permissions or make the document public.

A user can separately approve posting a link to a Slack channel where the bot has access. If Drive is connected, Slack uses a successfully exported Google Doc link. A failed or unfinished export remains visible and must not silently become a different link. If Drive is not connected, Slack posts the authenticated meeting-notes link on this platform.

Posting a link does not grant access. Channel members may still need Drive permissions or workspace membership to read it. Confirm channel audience before posting. Meeting content, provider errors, and credentials must not enter logs.

## Authorization

Drive uses a separately encrypted Google connector grant with `drive.file`, not unrestricted Drive access. Incremental consent preserves existing Google grants and inspects returned scope. The Google account is verified and bound to the current owner/session during connection.

Slack uses workspace-bound OAuth bot access with `chat:write`. Channel IDs are explicitly configured for each post; no channel-list scopes are requested merely to post a link. The bot must have channel access. Slack connection never creates an account session.

All export mutations require authenticated membership, CSRF validation, an explicit viewed generation, and an immutable transcript/summary source. Durable operation records distinguish pending, successful, failed, and unknown outcomes. Ambiguous external writes never automatically create another document or message.

## Recovery

A created document ID is saved before inserting content. A timeout before obtaining that ID is an unknown create outcome, not proof that no document exists. A later insertion failure must not recreate the document. Unknown outcomes need operator reconciliation before retry.

Slack success requires provider success, not HTTP status alone. Timeouts or uncertain responses remain unknown to prevent duplicate messages. Local operation keys cannot promise exactly-once remote writes.

## Deployment and testing

Registered Google/Slack OAuth applications, callbacks, encrypted credential storage, and authorized provider scopes are required for live use. Local tests use synthetic artifacts and mocked providers. No live document creation, Slack post, Google grant, or deployment is implied by those tests.
