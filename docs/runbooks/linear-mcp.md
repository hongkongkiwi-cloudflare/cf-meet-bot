# Linear MCP and approved exports

## Connection

Linear documents server-side use of an existing OAuth access token with its hosted MCP service. The product uses the fixed read-only endpoint `https://mcp.linear.app/mcp/readonly` for connection diagnostics and tool discovery. The normal write-capable endpoint is not exposed to the summarizer.

Enable the MCP setting only after connecting Linear. The diagnostic initializes the protocol, confirms a supported negotiated version, acknowledges initialization, and lists tools with pagination bounds. It does not call those tools. Tokens and protocol session identifiers stay server-side.

## Issue creation

Approved action export uses the GraphQL API, not a transcript-controlled tool call. The user must approve the specific meeting generation and action index. Server-side checks confirm membership, transcript evidence, configured destination, and an accessible connected workspace.

A durable export record prevents ordinary repeated approvals from issuing another request. A timeout, malformed write response, provider errors with uncertain commit, or crashed pending operation can leave an unknown outcome. Check Linear manually before reconciliation. Do not claim exactly-once issue creation or retry an ambiguous mutation blindly.

Project, label, member, and issue-input field shapes must be verified against the installed first-party SDK schema. SDK type availability is not proof that a particular account has access to those resources.

## Credentials and permissions

Use a registered OAuth application with narrow `read,issues:create` scopes and PKCE. Linear notes that `issues:create` also permits updates and attachments; it is not a strict create-only capability. Access and rotating refresh tokens require encrypted storage and serialized refresh.

Source: https://linear.app/docs/mcp.md and https://linear.app/developers/oauth-2-0-authentication . Live account connection and issue creation are not performed by local tests.
