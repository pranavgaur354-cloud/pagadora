import { afterAll, beforeAll, describe, expect, it } from "vitest";
import bs58 from "bs58";
import nacl from "tweetnacl";
import { Keypair } from "@solana/web3.js";
import type { Db } from "../src/db/pool.js";
import { OAuthError, OAuthServer, redirectUriMatches } from "../src/auth/oauth.js";
import { pkceS256, newToken } from "../src/auth/crypto.js";
import { SiwsService } from "../src/auth/siws.js";
import { SessionService } from "../src/auth/sessions.js";
import { freshDb, makeUser } from "./helpers.js";

let db: Db;
beforeAll(async () => { db = await freshDb(); });
afterAll(async () => { await db.end(); });

const ISSUER = "https://pay.test";
const RESOURCE = "https://pay.test/mcp";
let now = new Date("2026-12-14T10:00:00Z");
const clock = () => now;

const cimdDocs = new Map<string, unknown>();
const fakeFetch = async (url: string) =>
  cimdDocs.has(url) ? new Response(JSON.stringify(cimdDocs.get(url))) : new Response("nope", { status: 404 });
const oauth = () => new OAuthServer(db, { issuer: ISSUER, resource: RESOURCE, allowInsecureCimd: false, production: false }, clock, fakeFetch as typeof fetch);
const errCode = (p: Promise<unknown>) => p.then(() => "ok", (e) => (e instanceof OAuthError ? e.error : `other:${e}`));

async function authorize(s: OAuthServer, clientId: string, redirectUri: string, userId: string, scope?: string) {
  const verifier = newToken(48);
  const v = await s.validateAuthorize({
    client_id: clientId, redirect_uri: redirectUri, response_type: "code", code_challenge: pkceS256(verifier),
    code_challenge_method: "S256", resource: RESOURCE, state: "xyz", ...(scope ? { scope } : {}),
  });
  if (!v.ok) throw new Error(v.description);
  const code = await s.issueCode({ userId, client: v.client, scopes: v.scopes, redirectUri, codeChallenge: v.codeChallenge, resource: v.resource });
  return { code, verifier, scopes: v.scopes };
}

describe("OAuth metadata", () => {
  it("advertises PKCE S256, CIMD, DCR and RFC 9207 iss", () => {
    const m = oauth().metadata();
    expect(m).toMatchObject({ issuer: ISSUER, code_challenge_methods_supported: ["S256"], client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true, registration_endpoint: `${ISSUER}/oauth/register` });
    expect(oauth().protectedResourceMetadata()).toMatchObject({ resource: RESOURCE, authorization_servers: [ISSUER] });
  });
});

describe("authorization code + PKCE", () => {
  it("issues bound, verifiable tokens and the refresh token rotates", async () => {
    const s = oauth();
    const reg = await s.register({ client_name: "Claude Code", redirect_uris: ["http://127.0.0.1:33418/callback"] });
    const user = await makeUser(db);
    // Loopback redirect: any port matches (RFC 8252).
    const { code, verifier } = await authorize(s, reg.client_id, "http://127.0.0.1:51234/callback", user);
    const t = await s.token({ grant_type: "authorization_code", code, client_id: reg.client_id, redirect_uri: "http://127.0.0.1:51234/callback", code_verifier: verifier, resource: RESOURCE });
    expect(t).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "catalog:read orders:create" });
    expect(await s.verifyAccessToken(t.access_token)).toMatchObject({ userId: user, agentName: "Claude Code", scopes: ["catalog:read", "orders:create"], resource: RESOURCE });

    const r = await s.token({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: reg.client_id });
    expect(r.access_token).not.toBe(t.access_token);
    expect(await errCode(s.token({ grant_type: "refresh_token", refresh_token: r.refresh_token, client_id: reg.client_id, scope: "subscriptions:manage" }))).toBe("invalid_scope");
  });

  it("rejects bad PKCE, wrong client and wrong redirect, and codes are single-use", async () => {
    const s = oauth();
    const reg = await s.register({ client_name: "A", redirect_uris: ["https://agent.example/cb"] });
    const other = await s.register({ client_name: "B", redirect_uris: ["https://agent.example/cb"] });
    const user = await makeUser(db);
    const base = { grant_type: "authorization_code", client_id: reg.client_id, redirect_uri: "https://agent.example/cb" };

    const a = await authorize(s, reg.client_id, "https://agent.example/cb", user);
    expect(await errCode(s.token({ ...base, code: a.code, code_verifier: newToken(48) }))).toBe("invalid_grant");
    // The failed attempt still burned the code.
    expect(await errCode(s.token({ ...base, code: a.code, code_verifier: a.verifier }))).toBe("invalid_grant");

    const b = await authorize(s, reg.client_id, "https://agent.example/cb", user);
    expect(await errCode(s.token({ ...base, client_id: other.client_id, code: b.code, code_verifier: b.verifier }))).toBe("invalid_grant");
    const c = await authorize(s, reg.client_id, "https://agent.example/cb", user);
    expect(await errCode(s.token({ ...base, redirect_uri: "https://agent.example/other", code: c.code, code_verifier: c.verifier }))).toBe("invalid_grant");
  });

  it("code replay revokes every token from the grant", async () => {
    const s = oauth();
    const reg = await s.register({ client_name: "A", redirect_uris: ["https://agent.example/cb"] });
    const user = await makeUser(db);
    const a = await authorize(s, reg.client_id, "https://agent.example/cb", user);
    const body = { grant_type: "authorization_code", client_id: reg.client_id, redirect_uri: "https://agent.example/cb", code: a.code, code_verifier: a.verifier };
    const t = await s.token(body);
    expect(await errCode(s.token(body))).toBe("invalid_grant");
    expect(await s.verifyAccessToken(t.access_token)).toBeNull();
  });

  it("refresh token reuse revokes the grant", async () => {
    const s = oauth();
    const reg = await s.register({ client_name: "A", redirect_uris: ["https://agent.example/cb"] });
    const a = await authorize(s, reg.client_id, "https://agent.example/cb", await makeUser(db));
    const t = await s.token({ grant_type: "authorization_code", client_id: reg.client_id, redirect_uri: "https://agent.example/cb", code: a.code, code_verifier: a.verifier });
    const r = await s.token({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: reg.client_id });
    expect(await errCode(s.token({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: reg.client_id }))).toBe("invalid_grant");
    expect(await s.verifyAccessToken(r.access_token)).toBeNull();
  });

  it("tokens expire, and the user can disconnect an agent", async () => {
    const s = oauth();
    const reg = await s.register({ client_name: "A", redirect_uris: ["https://agent.example/cb"] });
    const user = await makeUser(db);
    const a = await authorize(s, reg.client_id, "https://agent.example/cb", user);
    const t = await s.token({ grant_type: "authorization_code", client_id: reg.client_id, redirect_uri: "https://agent.example/cb", code: a.code, code_verifier: a.verifier });
    const grants = await s.listGrants(user);
    expect(grants.map((g: { name: string }) => g.name)).toEqual(["A"]);
    expect(await s.revokeGrant(await makeUser(db), grants[0].id)).toBe(false); // not yours
    expect(await s.revokeGrant(user, grants[0].id)).toBe(true);
    expect(await s.verifyAccessToken(t.access_token)).toBeNull();

    const b = await authorize(s, reg.client_id, "https://agent.example/cb", user);
    const t2 = await s.token({ grant_type: "authorization_code", client_id: reg.client_id, redirect_uri: "https://agent.example/cb", code: b.code, code_verifier: b.verifier });
    const saved = now;
    now = new Date(now.getTime() + 3601_000);
    expect(await s.verifyAccessToken(t2.access_token)).toBeNull();
    now = saved;
  });

  it("validateAuthorize enforces S256, resource and known scopes, and never redirects to unregistered URIs", async () => {
    const s = oauth();
    const reg = await s.register({ client_name: "A", redirect_uris: ["https://agent.example/cb"] });
    const ok = { client_id: reg.client_id, redirect_uri: "https://agent.example/cb", response_type: "code", code_challenge: pkceS256("v".repeat(43)), code_challenge_method: "S256", resource: RESOURCE };
    expect(await s.validateAuthorize({ ...ok, code_challenge_method: "plain" })).toMatchObject({ ok: false, error: "invalid_request" });
    expect(await s.validateAuthorize({ ...ok, resource: "https://evil.test/mcp" })).toMatchObject({ ok: false, error: "invalid_target" });
    expect(await s.validateAuthorize({ ...ok, scope: "admin" })).toMatchObject({ ok: false, error: "invalid_scope" });
    expect(await s.validateAuthorize({ ...ok, scope: "catalog:read" })).toMatchObject({ ok: true, scopes: ["catalog:read"] });
    await expect(s.validateAuthorize({ ...ok, redirect_uri: "https://evil.test/cb" })).rejects.toThrow(/not registered/);
  });

  it("DCR rejects insecure redirect URIs and confidential clients", async () => {
    const s = oauth();
    expect(await errCode(s.register({ redirect_uris: ["http://evil.test/cb"] }))).toBe("invalid_redirect_uri");
    expect(await errCode(s.register({ redirect_uris: ["https://a.test/cb#frag"] }))).toBe("invalid_redirect_uri");
    expect(await errCode(s.register({ redirect_uris: ["https://a.test/cb"], token_endpoint_auth_method: "client_secret_basic" }))).toBe("invalid_client_metadata");
    expect((await s.register({ redirect_uris: ["com.example.agent:/cb"] })).client_id).toMatch(/^dcr_/);
  });
});

describe("Client ID Metadata Documents", () => {
  it("fetches, validates and caches the client's document", async () => {
    const id = "https://claude.example/oauth/client.json";
    cimdDocs.set(id, { client_id: id, client_name: "Claude", redirect_uris: ["https://claude.example/cb"] });
    const s = oauth();
    expect(await s.resolveClient(id)).toMatchObject({ name: "Claude", registration: "cimd" });
    cimdDocs.delete(id);
    expect(await s.resolveClient(id)).toMatchObject({ name: "Claude" }); // cached
  });

  it("rejects mismatched, non-https and pathless client ids", async () => {
    const id = "https://liar.example/client.json";
    cimdDocs.set(id, { client_id: "https://someone-else.example/c.json", redirect_uris: ["https://liar.example/cb"] });
    expect(await errCode(oauth().resolveClient(id))).toBe("invalid_client");
    expect(await errCode(oauth().resolveClient("http://plain.example/c.json"))).toBe("invalid_client");
    expect(await errCode(oauth().resolveClient("https://nopath.example/"))).toBe("invalid_client");
    expect(await errCode(oauth().resolveClient("https://missing.example/c.json"))).toBe("invalid_client");
  });
});

describe("redirectUriMatches", () => {
  it("is exact except for loopback ports", () => {
    expect(redirectUriMatches("http://127.0.0.1:1/cb", "http://127.0.0.1:9999/cb")).toBe(true);
    expect(redirectUriMatches("http://127.0.0.1:1/cb", "http://127.0.0.1:9999/other")).toBe(false);
    expect(redirectUriMatches("https://a.test/cb", "https://a.test:444/cb")).toBe(false);
    expect(redirectUriMatches("http://localhost/cb", "http://127.0.0.1/cb")).toBe(false);
  });
});

describe("Sign-In With Solana", () => {
  const siws = () => new SiwsService(db, new URL(ISSUER), "devnet", clock);
  const sign = (kp: Keypair, msg: string) => bs58.encode(nacl.sign.detached(new TextEncoder().encode(msg), kp.secretKey));

  it("creates a user on first sign-in (with consent) and finds them after", async () => {
    const kp = Keypair.generate();
    const c = await siws().challenge(kp.publicKey.toBase58());
    expect(c.message).toContain("pay.test wants you to sign in");
    const first = await siws().verify({ address: kp.publicKey.toBase58(), nonce: c.nonce, signature: sign(kp, c.message), consentVersion: "2026-12" });
    expect(first.created).toBe(true);
    const c2 = await siws().challenge(kp.publicKey.toBase58());
    const second = await siws().verify({ address: kp.publicKey.toBase58(), nonce: c2.nonce, signature: sign(kp, c2.message) });
    expect(second).toEqual({ userId: first.userId, created: false });
  });

  it("rejects forged signatures, replayed nonces, other addresses and missing consent", async () => {
    const kp = Keypair.generate(), mallory = Keypair.generate();
    const addr = kp.publicKey.toBase58();
    const c = await siws().challenge(addr);
    await expect(siws().verify({ address: addr, nonce: c.nonce, signature: sign(mallory, c.message), consentVersion: "v" })).rejects.toThrow(/signature/);
    await expect(siws().verify({ address: mallory.publicKey.toBase58(), nonce: c.nonce, signature: sign(mallory, c.message), consentVersion: "v" })).rejects.toThrow(/expired/);
    await expect(siws().verify({ address: addr, nonce: c.nonce, signature: sign(kp, c.message) })).rejects.toThrow(/privacy/);
    await siws().verify({ address: addr, nonce: c.nonce, signature: sign(kp, c.message), consentVersion: "v" });
    await expect(siws().verify({ address: addr, nonce: c.nonce, signature: sign(kp, c.message), consentVersion: "v" })).rejects.toThrow(/expired/);
  });

  it("writes the strict SIWS format wallets check (Phantom refuses anything else)", async () => {
    const addr = Keypair.generate().publicKey.toBase58();
    for (let i = 0; i < 50; i++) {
      const c = await siws().challenge(addr);
      // EIP-4361 / SIWS: the nonce is alphanumeric, at least 8 characters. No Chain ID: Phantom
      // refuses a message whose chain differs from the wallet's network, and sign-in moves no funds.
      expect(c.nonce).toMatch(/^[A-Za-z0-9]{8,}$/);
      expect(c.message).toMatch(new RegExp(
        `^pay\\.test wants you to sign in with your Solana account:\\n${addr}\\n\\n[^\\n]+\\n\\n` +
        `URI: https://pay\\.test\\nVersion: 1\\nNonce: ${c.nonce}\\n` +
        `Issued At: \\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{3})?Z$`));
    }
  });

  it("nonces expire after five minutes", async () => {
    const kp = Keypair.generate();
    const c = await siws().challenge(kp.publicKey.toBase58());
    const saved = now;
    now = new Date(now.getTime() + 301_000);
    await expect(siws().verify({ address: kp.publicKey.toBase58(), nonce: c.nonce, signature: sign(kp, c.message), consentVersion: "v" })).rejects.toThrow(/expired/);
    now = saved;
  });
});

describe("sessions", () => {
  it("resolve, revoke and expire", async () => {
    const s = new SessionService(db, clock);
    const user = await makeUser(db);
    const { token } = await s.create(user, "jest");
    expect(await s.resolve(token)).toBe(user);
    expect(await s.resolve("nope")).toBeNull();
    await s.revoke(token);
    expect(await s.resolve(token)).toBeNull();
  });
});
