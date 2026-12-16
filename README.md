# Meet Bot

In development. A Google Meet assistant that captures authorized meetings with operator assistance, transcribes recordings after the meeting, and turns them into summaries and follow-up work.

## Status

Under active development. The Rust capture supervisor, authenticated Workers adapter, delayed transcription pipeline and web dashboard are in progress. Real Google Meet admission, live transcription and hosted end-to-end runs have not been verified. Do not use it as a production meeting assistant.

## Stack

- Rust capture supervisor with a container image.
- Cloudflare Workers adapter with D1 and private R2 storage.
- Delayed transcription through Deepgram and Workers AI.
- Web dashboard for workspaces, calendar events, summaries and exports.

## Boundaries

Only use controlled meetings with participant authorization. Do not use this project to bypass admission controls, account restrictions or recording consent.
