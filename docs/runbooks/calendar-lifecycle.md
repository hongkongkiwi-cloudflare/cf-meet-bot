# Calendar lifecycle and automatic attendance responses

## RSVP is separate from joining

A meeting without a supported Google Meet link remains a valid invitation. It is not joinable and must never dispatch the bot, but an eligible invitation can still receive a yes response. Cancelled, expired, or manually declined invitations are not accepted automatically.

RSVP always targets the freshly retrieved attendee marked `self` in the connected primary calendar. A configured bot email is not permission to edit another account's attendance. Connect the actual invited account if that identity should respond.

## Permission and opt-in

The default Calendar connection remains read-only. The workspace owner must separately grant primary-calendar event-write permission through the Google RSVP consent flow and enable automatic attendance responses. Admins/members cannot enable this automation on the owner's behalf.

The preference is versioned and bound to the current owner. Disabling it, disconnecting Google, or transferring workspace ownership invalidates pending local write authority. A remote request already dispatched cannot be recalled; its outcome is reconciled rather than blindly repeated.

## Conditional self update

The service fetches the event, checks live policy/installation state, and sends a minimal self-only patch with `attendeesOmitted: true`, `responseStatus: accepted`, and `If-Match` for the retrieved ETag. It never reconstructs the full attendee array. A precondition failure triggers at most one fresh read/recheck. Ambiguous requests become unknown and are read back on a later sync.

An HTTP success alone is not recorded as accepted: the returned event must show the expected self attendee accepted. Definitive rate limits retry only after a cooldown and fresh read. Status does not promise which guests receive notification emails.

## Cancellations and rearrangements

Sparse cancellation records are processed before requiring start/end or conference fields. Recurring occurrence identity uses series ID and original occurrence start, so rearrangement preserves the local meeting and its settings. Provider ID aliases retain cancellation lookup after a provider-ID change.

A changed time, removed link, invitation removal, cancellation, or connection change invalidates old capture schedules. Cancelled tombstones are retained. An event absent from a moving list window is marked out of window, not falsely declared cancelled; detail remains addressable while active lists hide it.

## Background behavior and limits

Owner-opted-in workspaces receive a bounded background sync approximately every five minutes, with at most three workspaces per cron invocation. Per-sync RSVP work is bounded by count and lease budget; remaining invitations are considered on later syncs. This is not full push-watch/incremental synchronization or multi-calendar support.

Local tests use mocked Google responses. No real RSVP, account grant, recording, or deployment is performed by the test suite. Live Google writes remain outside local-only authorization.
