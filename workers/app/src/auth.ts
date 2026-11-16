import { createRemoteJWKSet, jwtVerify } from "jose";
import type { Session } from "./security.ts";
import { appOrigin, base64url, boundedJson, cookie, hash, HttpError, object, randomToken, secureCookie } from "./runtime.ts";
import type { Env } from "./runtime.ts";

const GOOGLE_JWKS = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"));
const SESSION_SECONDS = 7 * 24 * 60 * 60;
export interface AuthSession extends Session { tokenHash: string; email: string; organizationName: string; csrfToken: string }
export interface Tokens { access_token: string; refresh_token?: string; expires_at: number; scope: string }
export type Provider = "google" | "linear" | "google_drive" | "slack";
export async function session(request: Request, env: Env): Promise<AuthSession | null> {
  const token = cookie(request, "__Host-session");
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const tokenHash = await hash(token);
  const row = await env.JOBS.prepare(`SELECT s.user_id, s.organization_id, s.csrf_token, u.email, o.name, m.role
    FROM sessions s JOIN users u ON u.id = s.user_id JOIN organizations o ON o.id = s.organization_id
    JOIN memberships m ON m.organization_id = s.organization_id AND m.user_id = s.user_id
    WHERE s.token_hash = ? AND s.expires_at > ?`).bind(tokenHash, Date.now()).first<{
      user_id: string; organization_id: string; csrf_token: string; email: string; name: string; role: Session["role"];
    }>();
  return row ? { tokenHash, userId: row.user_id, organizationId: row.organization_id, role: row.role, email: row.email, organizationName: row.name, csrfToken: row.csrf_token } : null;
}
export function csrf(request: Request, env: Env, auth: AuthSession): void {
  if (request.headers.get("origin") !== appOrigin(env) || request.headers.get("x-csrf-token") !== auth.csrfToken) throw new HttpError(403, "Invalid CSRF token or origin");
}
async function encryptionKey(env: Env): Promise<CryptoKey> {
  let bytes: Uint8Array;
  try { bytes = Uint8Array.from(atob(env.TOKEN_ENCRYPTION_KEY), c => c.charCodeAt(0)); }
  catch { throw new Error("Invalid token encryption configuration"); }
  if (bytes.length !== 32) throw new Error("Invalid token encryption configuration");
  return crypto.subtle.importKey("raw", Uint8Array.from(bytes).buffer, "AES-GCM", false, ["encrypt", "decrypt"]);
}
export async function encryptTokens(env: Env, org: string, provider: string, tokens: Tokens): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(`${org}:${provider}`) }, await encryptionKey(env), new TextEncoder().encode(JSON.stringify(tokens)));
  return `v1.${base64url(iv)}.${base64url(new Uint8Array(ciphertext))}`;
}
export async function decryptTokens(env: Env, org: string, provider: string, encrypted: string): Promise<Tokens> {
  const decode = (value: string) => Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
  const [version, iv, ciphertext] = encrypted.split(".");
  if (version !== "v1" || !iv || !ciphertext) throw new Error("Invalid stored credential version");
  const clear = await crypto.subtle.decrypt({ name: "AES-GCM", iv: decode(iv), additionalData: new TextEncoder().encode(`${org}:${provider}`) }, await encryptionKey(env), decode(ciphertext));
  const value = object(JSON.parse(new TextDecoder().decode(clear)));
  if (typeof value.access_token !== "string" || typeof value.expires_at !== "number" || typeof value.scope !== "string") throw new Error("Invalid stored credentials");
  return value as unknown as Tokens;
}
export async function saveTokens(env: Env, org: string, provider: string, tokens: Tokens, metadata: Record<string, string> = {}, expectedOwnerId?: string): Promise<void> {
  const result = await env.JOBS.prepare(`INSERT INTO oauth_connections (organization_id, provider, encrypted_tokens, version, metadata_json)
    SELECT ?, ?, ?, ?, ? WHERE ? IS NULL OR EXISTS (SELECT 1 FROM memberships WHERE organization_id = ? AND user_id = ? AND role = 'owner')
    ON CONFLICT (organization_id, provider) DO UPDATE SET encrypted_tokens = excluded.encrypted_tokens, version = excluded.version,
      refresh_claim = NULL, refresh_until = NULL, sync_claim = NULL, sync_until = NULL, mcp_status = 'untested', metadata_json = excluded.metadata_json`)
    .bind(org, provider, await encryptTokens(env, org, provider, tokens), crypto.randomUUID(), JSON.stringify(metadata), expectedOwnerId ?? null, org, expectedOwnerId ?? null).run();
  if (result.meta.changes !== 1) throw new HttpError(409, "Workspace ownership changed during connection. Restart authorization.");
}
class OAuthExchangeRejected extends HttpError {
  readonly providerStatus: number;
  constructor(providerStatus: number) { super(502, "OAuth exchange rejected. Reconnect the account."); this.providerStatus = providerStatus; }
}
async function tokenRequest(url: string, params: URLSearchParams, basic?: string): Promise<Record<string, unknown>> {
  let response: Response;
  try { response = await fetch(url, { method: "POST", redirect: "manual", headers: { "Content-Type": "application/x-www-form-urlencoded", ...(basic ? { Authorization: `Basic ${basic}` } : {}) }, body: params, signal: AbortSignal.timeout(20_000) }); }
  catch { throw new HttpError(502, "OAuth provider unavailable"); }
  if (!response.ok) { await response.body?.cancel(); throw new OAuthExchangeRejected(response.status); }
  return object(await boundedJson(response, 64 * 1024));
}
function normalizeTokens(value: Record<string, unknown>, previous?: Tokens): Tokens {
  if (typeof value.access_token !== "string" || !value.access_token || typeof value.expires_in !== "number" || value.expires_in <= 0) throw new HttpError(502, "Invalid OAuth token response");
  return { access_token: value.access_token, refresh_token: typeof value.refresh_token === "string" ? value.refresh_token : previous?.refresh_token,
    expires_at: Date.now() + value.expires_in * 1000, scope: typeof value.scope === "string" ? value.scope : previous?.scope ?? "" };
}
function slackTokens(value: Record<string, unknown>, previous?: Tokens): Tokens {
  if (value.ok !== true || typeof value.access_token !== "string" || !value.access_token || typeof value.scope !== "string") throw new HttpError(502, "Slack authorization rejected");
  if (value.expires_in !== undefined && (typeof value.expires_in !== "number" || value.expires_in <= 0 || !Number.isFinite(value.expires_in))) throw new HttpError(502, "Invalid Slack token expiry");
  return { access_token: value.access_token, refresh_token: typeof value.refresh_token === "string" ? value.refresh_token : previous?.refresh_token,
    scope: value.scope, expires_at: typeof value.expires_in === "number" ? Date.now() + value.expires_in * 1000 : Number.MAX_SAFE_INTEGER };
}
function slackBasic(env: Env): string {
  if (!env.SLACK_CLIENT_ID || !env.SLACK_CLIENT_SECRET) throw new HttpError(503, "Slack connector is not configured");
  return btoa(`${env.SLACK_CLIENT_ID}:${env.SLACK_CLIENT_SECRET}`);
}
export async function accessToken(env: Env, org: string, provider: Provider): Promise<string> {
  const row = await env.JOBS.prepare("SELECT encrypted_tokens, version, refresh_claim, refresh_until FROM oauth_connections WHERE organization_id = ? AND provider = ?")
    .bind(org, provider).first<{ encrypted_tokens: string; version: string; refresh_claim: string | null; refresh_until: number | null }>();
  if (!row) throw new HttpError(409, `Connect ${provider} first`);
  let tokens = await decryptTokens(env, org, provider, row.encrypted_tokens);
  if (tokens.expires_at > Date.now() + 60_000) return tokens.access_token;
  if (!tokens.refresh_token) throw new HttpError(409, `Reconnect ${provider}; authorization expired`);
  if (row.refresh_claim) throw new HttpError(409, row.refresh_until! > Date.now() ? "Authorization refresh is in progress. Try again shortly." : `Reconnect ${provider}; a previous refresh outcome is unknown`);
  if (row.refresh_until && row.refresh_until > Date.now()) throw new HttpError(409, "Authorization provider is rate limited. Try again shortly.");
  const claim = crypto.randomUUID();
  const acquired = await env.JOBS.prepare(`UPDATE oauth_connections SET refresh_claim = ?, refresh_until = ?
    WHERE organization_id = ? AND provider = ? AND version = ? AND refresh_claim IS NULL AND (refresh_until IS NULL OR refresh_until <= ?)`)
    .bind(claim, Date.now() + 60_000, org, provider, row.version, Date.now()).run();
  if (acquired.meta.changes !== 1) throw new HttpError(409, "Connection changed or is refreshing. Try again.");
  const isGoogle = provider === "google" || provider === "google_drive";
  const params = new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refresh_token,
    ...(provider === "slack" ? {} : { client_id: isGoogle ? env.GOOGLE_CLIENT_ID : env.LINEAR_CLIENT_ID,
      client_secret: isGoogle ? env.GOOGLE_CLIENT_SECRET : env.LINEAR_CLIENT_SECRET }) });
  // An interrupted rotating-token exchange requires reconnect, never a second automatic refresh.
  let refreshed: Record<string, unknown>;
  try { refreshed = await tokenRequest(provider === "slack" ? "https://slack.com/api/oauth.v2.access" : isGoogle ? "https://oauth2.googleapis.com/token" : "https://api.linear.app/oauth/token", params, provider === "slack" ? slackBasic(env) : undefined); }
  catch (error) {
    if (error instanceof OAuthExchangeRejected && error.providerStatus === 429) {
      await env.JOBS.prepare(`UPDATE oauth_connections SET refresh_claim = NULL, refresh_until = ?
        WHERE organization_id = ? AND provider = ? AND version = ? AND refresh_claim = ?`)
        .bind(Date.now() + 60_000, org, provider, row.version, claim).run();
      throw new HttpError(409, "Authorization provider is rate limited. Try again shortly.");
    }
    throw error;
  }
  tokens = provider === "slack" ? slackTokens(refreshed, tokens) : normalizeTokens(refreshed, tokens);
  const updated = await env.JOBS.prepare(`UPDATE oauth_connections SET encrypted_tokens = ?, refresh_claim = NULL, refresh_until = NULL
    WHERE organization_id = ? AND provider = ? AND version = ? AND refresh_claim = ? AND refresh_until > ?`)
    .bind(await encryptTokens(env, org, provider, tokens), org, provider, row.version, claim, Date.now()).run();
  if (updated.meta.changes !== 1) throw new HttpError(409, "Connection changed during refresh. Reconnect if needed.");
  return tokens.access_token;
}
export async function startOAuth(request: Request, env: Env, auth: AuthSession | null, provider: Provider): Promise<Response> {
  const url = new URL(request.url);
  const requestedPurpose = url.searchParams.get("purpose") ?? url.searchParams.get("mode");
  const purpose = provider === "slack" ? "slack" : provider === "google_drive" ? "drive" : provider === "linear" ? "linear" : requestedPurpose === "calendar_rsvp" ? "calendar_rsvp" : requestedPurpose === "calendar" ? "calendar" : "signin";
  if (provider === "slack") slackBasic(env);
  if (purpose !== "signin" && (!auth || auth.role !== "owner")) throw new HttpError(403, "Organization owner sign-in required");
  const state = randomToken();
  const verifier = randomToken();
  const nonce = randomToken();
  await env.JOBS.prepare("DELETE FROM oauth_states WHERE expires_at <= ?").bind(Date.now()).run();
  await env.JOBS.prepare("INSERT INTO oauth_states (state_hash, provider, purpose, session_hash, organization_id, verifier, nonce, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(await hash(state), provider, purpose, purpose === "signin" ? null : auth!.tokenHash, purpose === "signin" ? null : auth!.organizationId, verifier, nonce, Date.now() + 10 * 60_000).run();
  const redirect = `${appOrigin(env)}/auth/${provider}/callback`;
  const isGoogle = provider === "google" || provider === "google_drive";
  const destination = new URL(provider === "slack" ? "https://slack.com/oauth/v2/authorize" : isGoogle ? "https://accounts.google.com/o/oauth2/v2/auth" : "https://linear.app/oauth/authorize");
  destination.search = new URLSearchParams({ client_id: provider === "slack" ? env.SLACK_CLIENT_ID! : isGoogle ? env.GOOGLE_CLIENT_ID : env.LINEAR_CLIENT_ID, redirect_uri: redirect,
    response_type: "code", state, ...(provider === "slack" ? {} : { code_challenge: base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)))), code_challenge_method: "S256" }),
    scope: provider === "slack" ? "chat:write" : isGoogle ? purpose === "drive" ? "openid email https://www.googleapis.com/auth/drive.file" : purpose === "calendar_rsvp" ? "openid email https://www.googleapis.com/auth/calendar.events.readonly https://www.googleapis.com/auth/calendar.events.owned" : purpose === "calendar" ? "openid email https://www.googleapis.com/auth/calendar.events.readonly" : "openid email" : "read,issues:create",
    ...(isGoogle ? { nonce, ...(purpose === "calendar" || purpose === "calendar_rsvp" || purpose === "drive" ? { access_type: "offline", prompt: "consent", include_granted_scopes: "true" } : {}) } : {}) }).toString();
  return new Response(null, { status: 302, headers: { Location: destination.href, "Set-Cookie": secureCookie("__Host-oauth", state, 600), "Cache-Control": "no-store" } });
}
export async function callbackOAuth(request: Request, env: Env, auth: AuthSession | null, provider: Provider): Promise<Response> {
  const url = new URL(request.url);
  const state = url.searchParams.get("state");
  if (!state || !/^[A-Za-z0-9_-]{43}$/.test(state) || cookie(request, "__Host-oauth") !== state) throw new HttpError(400, "OAuth state mismatch. Restart connection.");
  const row = await env.JOBS.prepare(`DELETE FROM oauth_states WHERE state_hash = ? AND provider = ? AND expires_at > ?
    RETURNING purpose, session_hash, organization_id, verifier, nonce`).bind(await hash(state), provider, Date.now()).first<{
      purpose: string; session_hash: string | null; organization_id: string | null; verifier: string; nonce: string;
    }>();
  if (!row) throw new HttpError(400, "OAuth state expired or already used");
  if (row.purpose !== "signin" && (!auth || auth.tokenHash !== row.session_hash || auth.organizationId !== row.organization_id || auth.role !== "owner")) throw new HttpError(403, "OAuth session changed. Restart connection.");
  const code = url.searchParams.get("code");
  if (!code || code.length > 4096 || url.searchParams.has("error")) throw new HttpError(400, "OAuth authorization was not completed");
  const isGoogle = provider === "google" || provider === "google_drive";
  const value = await tokenRequest(provider === "slack" ? "https://slack.com/api/oauth.v2.access" : isGoogle ? "https://oauth2.googleapis.com/token" : "https://api.linear.app/oauth/token", new URLSearchParams({
    grant_type: "authorization_code", code, redirect_uri: `${appOrigin(env)}/auth/${provider}/callback`,
    ...(provider === "slack" ? {} : { code_verifier: row.verifier, client_id: isGoogle ? env.GOOGLE_CLIENT_ID : env.LINEAR_CLIENT_ID, client_secret: isGoogle ? env.GOOGLE_CLIENT_SECRET : env.LINEAR_CLIENT_SECRET }),
  }), provider === "slack" ? slackBasic(env) : undefined);
  const tokens = provider === "slack" ? slackTokens(value) : normalizeTokens(value);
  const headers = new Headers({ Location: appOrigin(env), "Cache-Control": "no-store" });
  headers.append("Set-Cookie", secureCookie("__Host-oauth", "", 0));
  if (isGoogle) {
    if (typeof value.id_token !== "string") throw new HttpError(502, "Google did not return verified identity");
    let identity;
    try { identity = (await jwtVerify(value.id_token, GOOGLE_JWKS, { audience: env.GOOGLE_CLIENT_ID, issuer: ["https://accounts.google.com", "accounts.google.com"], requiredClaims: ["sub", "exp", "iat", "nonce", "email"] })).payload; }
    catch { throw new HttpError(401, "Google identity verification failed"); }
    if (identity.nonce !== row.nonce || identity.email_verified !== true || typeof identity.email !== "string" || typeof identity.sub !== "string") throw new HttpError(401, "Google identity verification failed");
    if (row.purpose === "signin") {
      const id = crypto.randomUUID();
      await env.JOBS.prepare("INSERT INTO users (id, google_sub, email, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (google_sub) DO UPDATE SET email = excluded.email").bind(id, identity.sub, identity.email, Date.now()).run();
      const user = await env.JOBS.prepare("SELECT id FROM users WHERE google_sub = ?").bind(identity.sub).first<{ id: string }>();
      if (!user) throw new Error("Identity persistence failed");
      await env.JOBS.prepare("INSERT INTO organizations (id, name, personal_user_id) VALUES (?, ?, ?) ON CONFLICT (personal_user_id) DO NOTHING").bind(crypto.randomUUID(), "Personal workspace", user.id).run();
      const org = await env.JOBS.prepare("SELECT id FROM organizations WHERE personal_user_id = ?").bind(user.id).first<{ id: string }>();
      if (!org) throw new Error("Organization persistence failed");
      await env.JOBS.prepare("INSERT INTO memberships (organization_id, user_id, role) VALUES (?, ?, 'owner') ON CONFLICT DO NOTHING").bind(org.id, user.id).run();
      const sessionToken = randomToken();
      await env.JOBS.prepare("INSERT INTO sessions (token_hash, user_id, organization_id, csrf_token, expires_at) VALUES (?, ?, ?, ?, ?)")
        .bind(await hash(sessionToken), user.id, org.id, randomToken(), Date.now() + SESSION_SECONDS * 1000).run();
      headers.append("Set-Cookie", secureCookie("__Host-session", sessionToken, SESSION_SECONDS));
    } else {
      const user = await env.JOBS.prepare("SELECT google_sub FROM users WHERE id = ?").bind(auth!.userId).first<{ google_sub: string }>();
      if (user?.google_sub !== identity.sub) throw new HttpError(403, "Connect the Google account used to sign in");
      const scopes = tokens.scope.split(/\s+/);
      const requiredScopes = provider === "google_drive" ? ["https://www.googleapis.com/auth/drive.file"] : row.purpose === "calendar_rsvp" ? ["https://www.googleapis.com/auth/calendar.events.owned", "https://www.googleapis.com/auth/calendar.events"] : ["https://www.googleapis.com/auth/calendar.events.readonly", "https://www.googleapis.com/auth/calendar.events.owned", "https://www.googleapis.com/auth/calendar.events"];
      if (!requiredScopes.some(scope => scopes.includes(scope))) throw new HttpError(403, "Required Google connector permission was not granted");
      if (!tokens.refresh_token) {
        const prior = await env.JOBS.prepare("SELECT encrypted_tokens, provider FROM oauth_connections WHERE organization_id = ? AND provider IN (?, 'google') ORDER BY CASE WHEN provider = ? THEN 0 ELSE 1 END LIMIT 1")
          .bind(auth!.organizationId, provider, provider).first<{ encrypted_tokens: string; provider: string }>();
        if (prior) tokens.refresh_token = (await decryptTokens(env, auth!.organizationId, prior.provider, prior.encrypted_tokens)).refresh_token;
      }
      await saveTokens(env, auth!.organizationId, provider, tokens, {}, auth!.userId);
    }
  } else if (provider === "slack") {
    const team = object(value.team);
    if (typeof team.id !== "string" || !/^[A-Z0-9]{2,64}$/.test(team.id) || !tokens.scope.split(",").includes("chat:write")) throw new HttpError(403, "Slack bot identity or chat permission missing");
    await saveTokens(env, auth!.organizationId, provider, tokens, { teamId: team.id, ...(typeof team.name === "string" ? { teamName: team.name.slice(0, 200) } : {}) }, auth!.userId);
  } else {
    const scopes = tokens.scope.split(/[ ,]+/);
    if (!scopes.includes("read") || !scopes.includes("issues:create")) throw new HttpError(403, "Linear read and issue creation permissions are required");
    await saveTokens(env, auth!.organizationId, provider, tokens, {}, auth!.userId);
  }
  return new Response(null, { status: 302, headers });
}
