# Product interface verification

## Scope

Google-only account login, personal/shared workspaces, invitation/ownership management, Calendar sync, configurable summary preferences, Linear approval/export, read-only MCP diagnostics, and the dashboard. Google Docs/Slack export verification is tracked separately as it is added.

## Current executable evidence

- Eighteen independent policy tests qualified against deliberate security/workspace stubs before implementation.
- App typecheck and thirty-four tests passed before review fixes. After classified transfer/MCP/retry fixes, thirty-eight app tests passed.
- Pipeline typecheck and forty-four tests passed, including effective organization/meeting summary settings.
- Frontend typecheck and production build passed.
- App Worker dry-run build passed with SPA assets and named shared D1/R2 resources. No deployment occurred.

## Review

The primary read-only security review identified three state-transition issues. Parent classification accepted them: ownership transfer retained prior-owner credentials, MCP completion could update a replacement connection, and definite Linear rejection had no explicit retry path. Fixes disconnect credentials atomically on transfer, fence auxiliary MCP writes to connection versions, and allow explicit configure-authorized retry only for definitive failed exports. Unknown outcomes remain non-retryable.

No live Google/Linear grants or external issues were created. Google signature/audience/issuer/nonce checks are implemented through JOSE, but a real provider callback has not been exercised. Disconnect currently removes local credentials without revoking the remote grant.

## Browser evidence

The official in-app browser rendered the real frontend against a separate loopback-only synthetic fixture API. Synthetic workspace/meeting labels are visible. The fixture is not referenced by production routing and makes no external requests.

Initial sign-in rendering exposed a logo layout issue, corrected in CSS. A first action click during hot reload timed out; it was not counted as passed. A later stable snapshot located the action button, opened explicit approval, and submitted only to the synthetic fixture. A later Docs button click timed out twice in the official runtime despite fresh DOM evidence; Docs GUI submission remains incomplete. Full-page screenshots repeated viewport content and were rejected as capture artifacts. Nonstitched desktop viewport acceptance passed after cosmetic repair; final mobile viewport acceptance also passed after sentence-case/spacing repairs. Screenshots do not establish provider integration behavior.

## Still not verified

Live OAuth, actual Calendar/Linear/MCP provider behavior, hosted capture/scheduling, deployment, email invitation delivery, retention operations, and unknown-write reconciliation. Invitation links are copyable; no email service is configured. Never report them as sent emails.
