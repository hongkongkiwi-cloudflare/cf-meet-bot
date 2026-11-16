# Product dashboard and account connections

## Boundaries

The product UI uses authenticated persisted APIs. Production views must show real connected data or honest empty/setup states. Development fixtures are not customer data and must never be enabled as a production authentication bypass.

Google sign-in establishes stable user identity from verified OIDC subject claims. Organizations and memberships are server-owned; the administrative capture bridge is not a customer session. API mutations require a session-bound CSRF token and same-origin checks.

## OAuth setup

Before live connection tests, register Google and Linear OAuth applications, configure exact callback URLs on the authorized application origin, and install secrets. A locally rendered connect button is not a verified provider grant.

Google requests Calendar event access only when connecting Calendar. Background synchronization requires offline access and retained refresh credentials. Disconnect must revoke/remove local access and stop using that installation.

Linear uses PKCE and organization/session-bound state. Request narrow read and issue permissions, not unrestricted administration. Tokens are encrypted at rest with a versioned application encryption key. Keys, refresh tokens, provider errors, and MCP headers must not be returned to the browser or logged.

## Summary configuration

Organization defaults define an approved model, prompt, and output language. Meeting overrides inherit omitted fields. The backend resolves settings at processing time. User instructions cannot remove the non-negotiable schema, citation, and untrusted-transcript boundaries.

Prompt and model selection do not prove summary factuality. The model has no Linear tools while summarizing; actions remain proposals until an authenticated user explicitly approves export.

## Linear approvals

Choose a team and optional project, assignee, and labels from the connected workspace. Review action text and transcript evidence before approval. Destination IDs are server-validated against that installation, not trusted because they arrived from a select control.

An approval operation is durably keyed by organization, meeting, generation, and action index. Completed operations reuse the stored issue reference. Ambiguous provider outcomes must enter an unknown/reconciliation state rather than blindly repeating issue creation. A local operation key alone cannot guarantee exactly-once external writes.

## MCP

Linear documents an existing OAuth token connection to `https://mcp.linear.app/mcp` and a read-only endpoint at `https://mcp.linear.app/mcp/readonly`. Keep this connection server-side. The initial product diagnostic negotiates the protocol and discovers tools using the read-only endpoint. It does not expose arbitrary endpoints or allow a transcript to invoke tools.

MCP is a tool interface, not the summary model. Direct GraphQL issue creation remains the controlled export path behind approval and durable operation state.

## Live authorization

No real account connection, issue creation, capture, deployment, or credit spending is implied by local mocked tests. Those require configured applications and separate operational authorization. Capture compatibility and scheduling readiness remain independent gates.
