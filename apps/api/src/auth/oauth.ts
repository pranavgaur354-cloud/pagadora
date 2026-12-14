import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { Db } from "../db/pool.js";
import { withTx } from "../db/pool.js";
import { newToken, pkceS256, safeEqual, sha256 } from "./crypto.js";

/** Scopes an agent can hold (spec §5.2). */
export const SCOPES = {
  "catalog:read": "Search vouchers and see prices",
  "orders:create": "Request purchases (you approve each one on your phone) and check their status",
  "subscriptions:manage": "Set up and cancel autopay plans within limits you set on-chain",
} as const;
export type Scope = keyof typeof SCOPES;
export const DEFAULT_SCOPES: Scope[] = ["catalog:read", "orders:create"];

const ACCESS_TTL_S = 3600;
const REFRESH_TTL_S = 30 * 24 * 3600;
const CODE_TTL_S = 60;

export class OAuthError extends Error {
  constructor(readonly error: string, readonly description: string, readonly status = 400) {
    super(description);
  }
}

export interface OAuthConfig {
  issuer: string;        // e.g. https://pay.example.com (no trailing slash)
  resource: string;      // canonical MCP server URI, e.g. https://pay.example.com/mcp
  /** Allow CIMD documents served over http from localhost (tests/dev only). */
  allowInsecureCimd: boolean;
  production: boolean;
}

export interface ClientRecord {
  id: string;
  clientId: string;
  name: string;
  redirectUris: string[];
  registration: "dcr" | "cimd";
}

export interface VerifiedToken {
  userId: string;
  grantId: string;
  agentClientId: string;
  clientId: string;
  agentName: string;
  scopes: string[];
  resource: string;
  expiresAt: number;
}

type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** RFC 8252 §7.3: loopback redirect URIs match regardless of port. Everything else is exact. */
export function redirectUriMatches(registered: string, presented: string): boolean {
  if (registered === presented) return true;
  try {
    const a = new URL(registered), b = new URL(presented);
    return a.protocol === "http:" && b.protocol === "http:" && LOOPBACK.has(a.hostname) && a.hostname === b.hostname
      && a.pathname === b.pathname && a.search === b.search;
  } catch {
    return false;
  }
}

function sameResource(a: string, b: string) {
  const norm = (s: string) => s.split("#")[0]!.replace(/\/$/, "");
  return norm(a) === norm(b);
}

function isPrivateIp(ip: string): boolean {
  if (isIP(ip) === 6) return ip === "::1" || ip.startsWith("fc") || ip.startsWith("fd") || ip.startsWith("fe80");
  const [a, b] = ip.split(".").map(Number) as [number, number];
  return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

export class OAuthServer {
  constructor(
    private readonly db: Db,
    private readonly cfg: OAuthConfig,
    private readonly now: () => Date,
    private readonly fetcher: Fetcher = fetch,
  ) {}

  metadata() {
    const i = this.cfg.issuer;
    return {
      issuer: i,
      authorization_endpoint: `${i}/oauth/authorize`,
      token_endpoint: `${i}/oauth/token`,
      registration_endpoint: `${i}/oauth/register`,
      revocation_endpoint: `${i}/oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: Object.keys(SCOPES),
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    };
  }

  protectedResourceMetadata() {
    return {
      resource: this.cfg.resource,
      authorization_servers: [this.cfg.issuer],
      scopes_supported: Object.keys(SCOPES),
      bearer_methods_supported: ["header"],
      resource_name: "Agentic Pay",
    };
  }

  // ---------------- clients ----------------

  /** RFC 7591 dynamic registration (deprecated by MCP 2026-07-28 but still used by older clients). Public clients only. */
  async register(body: Record<string, unknown>) {
    const uris = body.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || !uris.every((u) => typeof u === "string" && this.acceptableRedirect(u))) {
      throw new OAuthError("invalid_redirect_uri", "redirect_uris must be https, loopback http, or a private-use scheme");
    }
    if (body.token_endpoint_auth_method && body.token_endpoint_auth_method !== "none") {
      throw new OAuthError("invalid_client_metadata", "only public clients (token_endpoint_auth_method=none) are supported");
    }
    const name = typeof body.client_name === "string" && body.client_name.trim() ? body.client_name.trim().slice(0, 80) : "Unnamed agent";
    const clientId = `dcr_${newToken(18)}`;
    await this.db.query(
      "INSERT INTO agent_clients (client_id, name, redirect_uris, registration, metadata) VALUES ($1,$2,$3,'dcr',$4)",
      [clientId, name, uris, JSON.stringify(body)]);
    return {
      client_id: clientId, client_id_issued_at: Math.floor(this.now().getTime() / 1000), client_name: name,
      redirect_uris: uris, grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }

  private acceptableRedirect(u: string): boolean {
    try {
      const url = new URL(u);
      if (url.hash) return false;
      if (url.protocol === "https:") return true;
      if (url.protocol === "http:") return LOOPBACK.has(url.hostname);
      return /^[a-z][a-z0-9+.-]*\.[a-z0-9+.-]+:$/.test(url.protocol); // reverse-DNS private-use scheme
    } catch {
      return false;
    }
  }

  async resolveClient(clientId: string): Promise<ClientRecord> {
    if (/^https?:\/\//.test(clientId)) return this.resolveCimd(clientId);
    const { rows } = await this.db.query("SELECT id, client_id, name, redirect_uris, registration FROM agent_clients WHERE client_id = $1", [clientId]);
    if (!rows[0]) throw new OAuthError("invalid_client", "unknown client_id");
    return { id: rows[0].id, clientId, name: rows[0].name, redirectUris: rows[0].redirect_uris, registration: rows[0].registration };
  }

  /** Client ID Metadata Document: client_id is an https URL serving its own metadata. */
  private async resolveCimd(clientId: string): Promise<ClientRecord> {
    const url = new URL(clientId);
    const insecureOk = this.cfg.allowInsecureCimd && url.protocol === "http:" && LOOPBACK.has(url.hostname);
    if ((url.protocol !== "https:" && !insecureOk) || url.pathname === "/" || url.hash) {
      throw new OAuthError("invalid_client", "client_id URL must be https with a path");
    }
    const cached = await this.db.query("SELECT id, name, redirect_uris, fetched_at FROM agent_clients WHERE client_id = $1", [clientId]);
    const c = cached.rows[0];
    if (c && c.fetched_at && this.now().getTime() - new Date(c.fetched_at).getTime() < 3600_000) {
      return { id: c.id, clientId, name: c.name, redirectUris: c.redirect_uris, registration: "cimd" };
    }
    if (this.cfg.production) {
      const addrs = await lookup(url.hostname, { all: true });
      if (addrs.some((a) => isPrivateIp(a.address))) throw new OAuthError("invalid_client", "client_id host resolves to a private address");
    }
    let doc: Record<string, unknown>;
    try {
      const res = await this.fetcher(clientId, { redirect: "error", signal: AbortSignal.timeout(5000), headers: { accept: "application/json" } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      if (text.length > 64 * 1024) throw new Error("document too large");
      doc = JSON.parse(text);
    } catch (e) {
      throw new OAuthError("invalid_client", `could not fetch client metadata: ${(e as Error).message}`);
    }
    if (doc.client_id !== clientId) throw new OAuthError("invalid_client", "metadata client_id does not match the URL");
    const uris = doc.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || !uris.every((u) => typeof u === "string" && this.acceptableRedirect(u))) {
      throw new OAuthError("invalid_client", "metadata redirect_uris missing or invalid");
    }
    const name = typeof doc.client_name === "string" && doc.client_name.trim() ? doc.client_name.trim().slice(0, 80) : url.host;
    const { rows } = await this.db.query<{ id: string }>(
      `INSERT INTO agent_clients (client_id, name, redirect_uris, registration, metadata, fetched_at)
       VALUES ($1,$2,$3,'cimd',$4,$5)
       ON CONFLICT (client_id) DO UPDATE SET name = EXCLUDED.name, redirect_uris = EXCLUDED.redirect_uris,
         metadata = EXCLUDED.metadata, fetched_at = EXCLUDED.fetched_at RETURNING id`,
      [clientId, name, uris, JSON.stringify(doc), this.now()]);
    return { id: rows[0]!.id, clientId, name, redirectUris: uris as string[], registration: "cimd" };
  }

  // ---------------- authorization ----------------

  /**
   * Validate an authorization request. Errors about client or redirect_uri must be shown to
   * the user (never redirected); `redirectable: true` errors go back to the client.
   */
  async validateAuthorize(q: Record<string, string | undefined>) {
    if (!q.client_id) throw new OAuthError("invalid_request", "client_id is required");
    const client = await this.resolveClient(q.client_id);
    const redirectUri = q.redirect_uri;
    if (!redirectUri || !client.redirectUris.some((r) => redirectUriMatches(r, redirectUri))) {
      throw new OAuthError("invalid_request", "redirect_uri is not registered for this client");
    }
    const fail = (error: string, description: string) => ({ ok: false as const, client, redirectUri, state: q.state, error, description });
    if (q.response_type !== "code") return fail("unsupported_response_type", "response_type must be code");
    if (!q.code_challenge || q.code_challenge_method !== "S256") return fail("invalid_request", "PKCE with S256 is required");
    if (!/^[A-Za-z0-9_-]{43,128}$/.test(q.code_challenge)) return fail("invalid_request", "malformed code_challenge");
    const resource = q.resource ?? this.cfg.resource;
    if (!sameResource(resource, this.cfg.resource)) return fail("invalid_target", "resource must be this MCP server");
    const requested = (q.scope ?? "").split(" ").filter(Boolean);
    const unknown = requested.filter((s) => !(s in SCOPES));
    if (unknown.length) return fail("invalid_scope", `unknown scope: ${unknown.join(" ")}`);
    const scopes = (requested.length ? requested : DEFAULT_SCOPES) as Scope[];
    return { ok: true as const, client, redirectUri, state: q.state, scopes, codeChallenge: q.code_challenge, resource: this.cfg.resource };
  }

  /** User consented: upsert the grant and mint a single-use code. */
  async issueCode(a: { userId: string; client: ClientRecord; scopes: Scope[]; redirectUri: string; codeChallenge: string; resource: string }) {
    return withTx(this.db, async (tx) => {
      const g = await tx.query<{ id: string }>(
        `INSERT INTO oauth_grants (user_id, agent_client_id, scopes, resource) VALUES ($1,$2,$3,$4)
         ON CONFLICT (user_id, agent_client_id) WHERE revoked_at IS NULL
         DO UPDATE SET scopes = EXCLUDED.scopes, updated_at = now() RETURNING id`,
        [a.userId, a.client.id, a.scopes, a.resource]);
      const code = newToken();
      await tx.query(
        `INSERT INTO oauth_codes (code_hash, grant_id, redirect_uri, code_challenge, scopes, resource, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [sha256(code), g.rows[0]!.id, a.redirectUri, a.codeChallenge, a.scopes, a.resource, new Date(this.now().getTime() + CODE_TTL_S * 1000)]);
      await tx.query("INSERT INTO audit_log (actor, action, subject, detail) VALUES ($1,'oauth.consent',$2,$3)",
        [`user:${a.userId}`, `grant:${g.rows[0]!.id}`, JSON.stringify({ client_id: a.client.clientId, scopes: a.scopes })]);
      return code;
    });
  }

  // ---------------- token endpoint ----------------

  async token(body: Record<string, string | undefined>) {
    if (body.grant_type === "authorization_code") return this.exchangeCode(body);
    if (body.grant_type === "refresh_token") return this.refresh(body);
    throw new OAuthError("unsupported_grant_type", "grant_type must be authorization_code or refresh_token");
  }

  /**
   * Validation failures are returned out of the transaction (not thrown inside it) so that
   * marking the code used and revoking a grant on replay are committed, not rolled back.
   */
  private async exchangeCode(b: Record<string, string | undefined>) {
    if (!b.code || !b.client_id || !b.redirect_uri || !b.code_verifier) throw new OAuthError("invalid_request", "code, client_id, redirect_uri and code_verifier are required");
    const out = await withTx(this.db, async (tx) => {
      const { rows } = await tx.query(
        `SELECT c.*, g.revoked_at AS grant_revoked, ac.client_id AS client_id
           FROM oauth_codes c JOIN oauth_grants g ON g.id = c.grant_id JOIN agent_clients ac ON ac.id = g.agent_client_id
          WHERE c.code_hash = $1 FOR UPDATE OF c`, [sha256(b.code!)]);
      const c = rows[0];
      if (!c) return new OAuthError("invalid_grant", "unknown code");
      if (c.used_at) {
        // Code replay: assume theft and kill everything issued from this grant (OAuth 2.1 §4.1.3).
        await this.revokeGrantTx(tx, c.grant_id, "code_reuse");
        return new OAuthError("invalid_grant", "code already used");
      }
      await tx.query("UPDATE oauth_codes SET used_at = $2 WHERE code_hash = $1", [c.code_hash, this.now()]);
      if (c.grant_revoked || new Date(c.expires_at) <= this.now()) return new OAuthError("invalid_grant", "code expired");
      if (c.client_id !== b.client_id) return new OAuthError("invalid_grant", "code was issued to another client");
      if (c.redirect_uri !== b.redirect_uri) return new OAuthError("invalid_grant", "redirect_uri mismatch");
      if (!safeEqual(pkceS256(b.code_verifier!), c.code_challenge)) return new OAuthError("invalid_grant", "PKCE verification failed");
      if (b.resource && !sameResource(b.resource, c.resource)) return new OAuthError("invalid_target", "resource mismatch");
      return this.issueTokens(tx, c.grant_id, c.scopes, c.resource);
    });
    if (out instanceof OAuthError) throw out;
    return out;
  }

  private async refresh(b: Record<string, string | undefined>) {
    if (!b.refresh_token || !b.client_id) throw new OAuthError("invalid_request", "refresh_token and client_id are required");
    const out = await withTx(this.db, async (tx) => {
      const { rows } = await tx.query(
        `SELECT t.*, g.revoked_at AS grant_revoked, ac.client_id AS client_id
           FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id JOIN agent_clients ac ON ac.id = g.agent_client_id
          WHERE t.token_hash = $1 AND t.kind = 'refresh' FOR UPDATE OF t`, [sha256(b.refresh_token!)]);
      const t = rows[0];
      if (!t || t.revoked_at || t.grant_revoked) return new OAuthError("invalid_grant", "refresh token revoked");
      if (t.client_id !== b.client_id) return new OAuthError("invalid_grant", "token was issued to another client");
      if (t.rotated_at) {
        await this.revokeGrantTx(tx, t.grant_id, "refresh_reuse");
        return new OAuthError("invalid_grant", "refresh token already used");
      }
      if (new Date(t.expires_at) <= this.now()) return new OAuthError("invalid_grant", "refresh token expired");
      if (b.resource && !sameResource(b.resource, t.resource)) return new OAuthError("invalid_target", "resource mismatch");
      const narrowed = b.scope ? b.scope.split(" ").filter(Boolean) : t.scopes;
      if (narrowed.some((s: string) => !t.scopes.includes(s))) return new OAuthError("invalid_scope", "cannot widen scope on refresh");
      await tx.query("UPDATE oauth_tokens SET rotated_at = $2 WHERE token_hash = $1", [t.token_hash, this.now()]);
      return this.issueTokens(tx, t.grant_id, narrowed, t.resource);
    });
    if (out instanceof OAuthError) throw out;
    return out;
  }

  private async issueTokens(tx: { query: Db["query"] }, grantId: string, scopes: string[], resource: string) {
    const access = newToken(), refresh = newToken();
    const now = this.now().getTime();
    await tx.query(
      `INSERT INTO oauth_tokens (token_hash, grant_id, kind, scopes, resource, expires_at) VALUES
         ($1,$3,'access',$4,$5,$6), ($2,$3,'refresh',$4,$5,$7)`,
      [sha256(access), sha256(refresh), grantId, scopes, resource, new Date(now + ACCESS_TTL_S * 1000), new Date(now + REFRESH_TTL_S * 1000)]);
    return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: scopes.join(" ") };
  }

  private async revokeGrantTx(tx: { query: Db["query"] }, grantId: string, reason: string) {
    await tx.query("UPDATE oauth_grants SET revoked_at = $2 WHERE id = $1 AND revoked_at IS NULL", [grantId, this.now()]);
    await tx.query("UPDATE oauth_tokens SET revoked_at = $2 WHERE grant_id = $1 AND revoked_at IS NULL", [grantId, this.now()]);
    await tx.query("INSERT INTO audit_log (actor, action, subject, detail) VALUES ('system','oauth.grant_revoked',$1,$2)",
      [`grant:${grantId}`, JSON.stringify({ reason })]);
  }

  /** RFC 7009: always 200, whether or not the token existed. */
  async revokeToken(token: string) {
    await this.db.query("UPDATE oauth_tokens SET revoked_at = $2 WHERE token_hash = $1 AND revoked_at IS NULL", [sha256(token), this.now()]);
  }

  /** Revoke from the app: the user disconnects an agent. */
  async revokeGrant(userId: string, grantId: string) {
    return withTx(this.db, async (tx) => {
      const g = await tx.query("SELECT 1 FROM oauth_grants WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL", [grantId, userId]);
      if (!g.rowCount) return false;
      await this.revokeGrantTx(tx, grantId, "user_disconnected");
      return true;
    });
  }

  async listGrants(userId: string) {
    const { rows } = await this.db.query(
      `SELECT g.id, ac.name, ac.client_id, g.scopes, g.created_at,
              (SELECT max(created_at) FROM oauth_tokens t WHERE t.grant_id = g.id) AS last_token_at
         FROM oauth_grants g JOIN agent_clients ac ON ac.id = g.agent_client_id
        WHERE g.user_id = $1 AND g.revoked_at IS NULL ORDER BY g.created_at DESC`, [userId]);
    return rows;
  }

  // ---------------- resource server side ----------------

  async verifyAccessToken(token: string): Promise<VerifiedToken | null> {
    const { rows } = await this.db.query(
      `SELECT t.grant_id, t.scopes, t.resource, t.expires_at, g.user_id, ac.id AS agent_client_id, ac.client_id, ac.name
         FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id JOIN agent_clients ac ON ac.id = g.agent_client_id
         JOIN users u ON u.id = g.user_id
        WHERE t.token_hash = $1 AND t.kind = 'access' AND t.revoked_at IS NULL AND g.revoked_at IS NULL
          AND t.expires_at > $2 AND u.deleted_at IS NULL`, [sha256(token), this.now()]);
    const r = rows[0];
    if (!r || !sameResource(r.resource, this.cfg.resource)) return null;
    return {
      userId: r.user_id, grantId: r.grant_id, agentClientId: r.agent_client_id, clientId: r.client_id, agentName: r.name,
      scopes: r.scopes, resource: r.resource, expiresAt: Math.floor(new Date(r.expires_at).getTime() / 1000),
    };
  }
}
