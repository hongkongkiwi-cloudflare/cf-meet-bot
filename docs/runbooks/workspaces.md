# Google accounts and workspaces

## Account policy

Google is the only sign-up and login provider. The verified Google OIDC subject is the stable user identifier; an email address supplied by a request is not an account identity. There are no password, email-code, Linear-login, or developer-authentication fallbacks.

Every account starts with a personal workspace. Users can create shared workspaces and switch among memberships. Switching updates the server session organization and rotates its CSRF token; the browser must reload session-scoped data rather than reusing the old workspace token.

## Invitations

Only the current owner can invite people or revoke invitations. Invitations target a normalized email, contain an expiring single-use token stored only as a hash, and assign admin or member role. The recipient must sign in through Google with the matching verified email and explicitly accept.

No outbound email service is configured. The owner receives a copyable invitation link; the UI must not claim an email was sent. Keep links private. Expired, revoked, or already-consumed invitations cannot grant another membership or higher privilege.

## Ownership

Transfer requires explicit confirmation by the current owner and an existing different member as recipient. Ownership changes and the former owner's demotion are one database transaction. Failed or concurrent transfers cannot leave a workspace without an owner or with two owners.

A personal workspace can be transferred. The transfer converts it to shared and creates a replacement personal workspace for the former owner in the same transaction. The account therefore retains a default personal workspace without making the transferred workspace privately owned by two users.

Owners cannot remove the current owner through the member-removal path. Transfer first. Membership checks are server-side for every request; a workspace ID in the browser is not authorization.

## Verification boundary

Local policy, SQLite, mocked OAuth, and rendered synthetic-UI checks are distinct from a real Google grant. OAuth application registration, deployment, live invitations, and provider writes require configured authorized accounts. Synthetic preview fixtures run in a separate local server and are not a production sign-in bypass.
