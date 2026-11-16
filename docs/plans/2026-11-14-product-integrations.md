# Dashboard and integrations

## Scope

Implement a persisted product UI and API for Google Calendar, configurable summaries, Linear destinations, and approved action export. Preserve the capture and processing readiness gates. Code implementation does not authorize deployment, real meeting recording, or creating Linear issues during development.

## Architecture

- `workers/app/` owns sessions, organization membership, encrypted OAuth credentials, Calendar sync, settings, meeting/result APIs, and explicit action approvals.
- `apps/web/` consumes same-origin product APIs and shows real persisted data or honest empty/setup states.
- Existing pipeline reads organization defaults and meeting overrides from the shared D1 database before constructing the summarizer.
- Google OAuth/OIDC uses single-use state and nonce, PKCE, cryptographic ID-token verification, secure server sessions, and encrypted refresh tokens.
- Linear OAuth requests narrow read and issue-management permissions. The same stored token can connect to the documented hosted MCP endpoint server-side.
- MCP connection testing discovers protocol tools. Do not expose arbitrary MCP URLs or let transcript text execute tools.
- Action export requires an explicit authenticated approval, validated destination, and a durable operation record. Unknown outcomes do not retry issue creation blindly.

## UI direction

A quiet utility interface: warm neutral surfaces, dark readable text, restrained teal actions, clear borders, system typography, compact meeting list beside a larger detail/settings area. Main tasks are connecting accounts, reviewing meeting results, editing inherited settings, and approving actions. Avoid fabricated meetings or statistics. Responsive layouts, visible keyboard focus, and explicit loading/error/empty states are required.

## Required checks

Independent failing-first tests for shared authorization/settings/approval contracts; actual SQLite membership/credential/approval operations; mocked provider OAuth/Calendar/Linear/MCP contracts; typecheck and build; browser interaction checks and independent screenshot acceptance. Security review covers auth, tenant isolation, OAuth state/replay, encrypted tokens, CSRF, action approval, and ambiguous external-write handling.

## Deployment prerequisites

Registered Google and Linear OAuth apps, authorized account/domain, real D1/R2 bindings, encryption secret, and approved routes. Verify exact Linear schema capabilities before enabling project/label/assignee writes. A UI connection button is not proof of a completed provider grant.
