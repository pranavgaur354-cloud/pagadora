import "@fastify/cookie";
import { createHmac } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { ApprovalService } from "../approvals/approval-service.js";
import { OAuthError, type OAuthServer, type Scope } from "../auth/oauth.js";
import { safeEqual } from "../auth/crypto.js";
import { SESSION_COOKIE, type SessionService } from "../auth/sessions.js";
import type { SiwsService } from "../auth/siws.js";
import type { Db } from "../db/pool.js";
import { CATEGORIES } from "../catalog/catalog.js";
import { DomainError } from "../errors.js";
import { selfPrincipal, type OrderView, type Principal, type QuoteView } from "../orders/engine.js";
import { consentPage, errorPage } from "./consent-page.js";

export interface RouteDeps {
  db: Db;
  oauth: OAuthServer;
  siws: SiwsService;
  sessions: SessionService;
  approvals: ApprovalService;
  baseUrl: string;
  sessionSecret: string;
  vapidPublicKey?: string | undefined;
  secureCookies: boolean;
  /** The in-app shop: the same catalogue and order engine an agent uses, asked by the user. */
  shop: {
    search(q: { category?: string }): Promise<unknown[]>;
    quote(p: Principal, sku: string, faceValueInr: number): Promise<QuoteView>;
    placeOrder(p: Principal, quoteId: string, idempotencyKey: string): Promise<OrderView>;
  };
}

const STATUS: Record<string, number> = {
  NOT_FOUND: 404, INVALID_INPUT: 400, QUOTE_EXPIRED: 410, APPROVAL_CLOSED: 409, WALLET_NOT_LINKED: 403,
  KYC_REQUIRED: 403, LIMIT_EXCEEDED: 403, OUT_OF_STOCK: 409, RATE_UNAVAILABLE: 503,
};

export function registerRoutes(app: FastifyInstance, d: RouteDeps) {
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof DomainError) return reply.code(STATUS[err.code] ?? 400).send({ error: err.code, message: err.message, ...err.details });
    if (err instanceof OAuthError) return reply.code(err.status).header("cache-control", "no-store").send({ error: err.error, error_description: err.description });
    if ((err as { validation?: unknown }).validation || err instanceof z.ZodError) return reply.code(400).send({ error: "INVALID_INPUT", message: (err as Error).message });
    app.log.error(err);
    return reply.code(500).send({ error: "INTERNAL", message: "internal error" });
  });

  const ctx = (req: FastifyRequest, actor: string) => ({ actor, ip: req.ip, userAgent: req.headers["user-agent"] });
  const sessionToken = (req: FastifyRequest) => {
    const raw = req.cookies[SESSION_COOKIE];
    if (!raw) return undefined;
    const u = req.unsignCookie(raw);
    return u.valid ? u.value ?? undefined : undefined;
  };
  const currentUser = (req: FastifyRequest) => d.sessions.resolve(sessionToken(req));
  /** JSON API: session cookie + a custom header, which cross-site forms cannot send (CSRF). */
  const requireUser = async (req: FastifyRequest, reply: FastifyReply) => {
    if (req.method !== "GET" && req.headers["x-requested-with"] !== "pagadora") {
      return reply.code(403).send({ error: "CSRF", message: "missing x-requested-with header" });
    }
    const userId = await currentUser(req);
    if (!userId) return reply.code(401).send({ error: "UNAUTHENTICATED" });
    (req as FastifyRequest & { userId: string }).userId = userId;
  };
  const uid = (req: FastifyRequest) => (req as FastifyRequest & { userId: string }).userId;

  // ---------- discovery ----------
  app.get("/.well-known/oauth-authorization-server", async () => d.oauth.metadata());
  app.get("/.well-known/oauth-protected-resource", async () => d.oauth.protectedResourceMetadata());
  app.get("/.well-known/oauth-protected-resource/mcp", async () => d.oauth.protectedResourceMetadata());

  // ---------- OAuth ----------
  app.post("/oauth/register", { config: { rateLimit: { max: 20, timeWindow: "1 hour" } } }, async (req, reply) =>
    reply.code(201).header("cache-control", "no-store").send(await d.oauth.register((req.body ?? {}) as Record<string, unknown>)));

  const csrf = (session: string, fields: Record<string, string>) =>
    createHmac("sha256", d.sessionSecret).update(session).update(JSON.stringify(Object.entries(fields).sort())).digest("base64url");

  const redirectWith = (reply: FastifyReply, redirectUri: string, params: Record<string, string | undefined>) => {
    const u = new URL(redirectUri);
    for (const [k, v] of Object.entries(params)) if (v !== undefined) u.searchParams.set(k, v);
    u.searchParams.set("iss", d.baseUrl);
    return reply.redirect(u.toString(), 302);
  };

  app.get("/oauth/authorize", async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    let v;
    try {
      v = await d.oauth.validateAuthorize(q);
    } catch (e) {
      if (e instanceof OAuthError) return reply.code(400).type("text/html").send(errorPage("Can't connect this agent", e.description));
      throw e;
    }
    if (!v.ok) return redirectWith(reply, v.redirectUri, { error: v.error, error_description: v.description, state: v.state });
    const token = sessionToken(req);
    if (!token || !(await d.sessions.resolve(token))) {
      return reply.redirect(`/app/login?next=${encodeURIComponent(req.url)}`, 302);
    }
    const hidden: Record<string, string> = {
      client_id: v.client.clientId, redirect_uri: v.redirectUri, scope: v.scopes.join(" "),
      code_challenge: v.codeChallenge, resource: v.resource, state: v.state ?? "",
    };
    hidden.csrf = csrf(token, hidden);
    return reply.type("text/html").header("cache-control", "no-store").header("x-frame-options", "DENY")
      .send(consentPage({ clientName: v.client.name, clientId: v.client.clientId, registration: v.client.registration, scopes: v.scopes, hidden }));
  });

  app.post("/oauth/authorize", async (req, reply) => {
    const b = req.body as Record<string, string>;
    const token = sessionToken(req);
    const userId = await d.sessions.resolve(token);
    if (!token || !userId) return reply.code(401).type("text/html").send(errorPage("Signed out", "Sign in again and retry from your agent."));
    const { csrf: sent, decision, ...fields } = b;
    if (!sent || !safeEqual(sent, csrf(token, fields))) return reply.code(403).type("text/html").send(errorPage("Request expired", "Retry from your agent."));
    const v = await d.oauth.validateAuthorize({ ...fields, response_type: "code", code_challenge_method: "S256" });
    if (!v.ok) return redirectWith(reply, v.redirectUri, { error: v.error, error_description: v.description, state: v.state });
    if (decision !== "approve") return redirectWith(reply, v.redirectUri, { error: "access_denied", state: v.state || undefined });
    const code = await d.oauth.issueCode({ userId, client: v.client, scopes: v.scopes as Scope[], redirectUri: v.redirectUri, codeChallenge: v.codeChallenge, resource: v.resource });
    return redirectWith(reply, v.redirectUri, { code, state: v.state || undefined });
  });

  app.post("/oauth/token", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (req, reply) =>
    reply.header("cache-control", "no-store").send(await d.oauth.token(req.body as Record<string, string>)));

  app.post("/oauth/revoke", async (req, reply) => {
    const t = (req.body as Record<string, string>)?.token;
    if (t) await d.oauth.revokeToken(t);
    return reply.code(200).send();
  });

  // ---------- sign-in ----------
  app.get("/api/auth/challenge", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req) =>
    d.siws.challenge(z.object({ address: z.string() }).parse(req.query).address));

  app.post("/api/auth/siws", async (req, reply) => {
    const b = z.object({ address: z.string(), nonce: z.string(), signature: z.string(), consentVersion: z.string().optional() }).parse(req.body);
    const { userId, created } = await d.siws.verify(b.consentVersion ? { ...b, consentVersion: b.consentVersion } : { address: b.address, nonce: b.nonce, signature: b.signature });
    const s = await d.sessions.create(userId, req.headers["user-agent"]);
    reply.setCookie(SESSION_COOKIE, s.token, { httpOnly: true, sameSite: "lax", secure: d.secureCookies, path: "/", expires: s.expiresAt, signed: true });
    return { userId, created };
  });

  app.post("/api/auth/logout", async (req, reply) => {
    const t = sessionToken(req);
    if (t) await d.sessions.revoke(t);
    reply.clearCookie(SESSION_COOKIE, { path: "/" });
    return { ok: true };
  });

  // ---------- app API ----------
  app.get("/api/me", { preHandler: requireUser }, async (req) => {
    const { rows } = await d.db.query(
      `SELECT u.id, u.kyc_status, array_agg(w.address) AS wallets FROM users u LEFT JOIN wallets w ON w.user_id = u.id
        WHERE u.id = $1 GROUP BY u.id`, [uid(req)]);
    return rows[0];
  });

  app.get("/api/approvals", { preHandler: requireUser }, async (req) => d.approvals.listPending(uid(req)));
  /** Capability URL: viewable by link (the action still needs the user's linked wallet). */
  app.get("/api/approvals/:id", async (req) => d.approvals.view(z.object({ id: z.uuid() }).parse(req.params).id));
  app.post("/api/approvals/:id/reject", { preHandler: requireUser }, async (req) => {
    await d.approvals.reject(z.object({ id: z.uuid() }).parse(req.params).id, uid(req), ctx(req, `user:${uid(req)}`));
    return { ok: true };
  });
  app.post("/api/approvals/:id/submit", async (req) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const { transaction } = z.object({ transaction: z.string().max(4096) }).parse(req.body);
    return { signature: await d.approvals.submitSigned(id, transaction, ctx(req, "wallet")) };
  });

  app.get("/api/orders", { preHandler: requireUser }, async (req) => {
    const { rows } = await d.db.query(
      `SELECT o.id, o.status, o.created_at, q.sku, q.item_inr::text, q.total_usdc::text, ac.name AS agent
         FROM orders o JOIN quotes q ON q.id = o.quote_id LEFT JOIN agent_clients ac ON ac.id = o.agent_client_id
        WHERE o.user_id = $1 ORDER BY o.created_at DESC LIMIT 50`, [uid(req)]);
    return rows;
  });

  /** Where an agent connects. Built from PUBLIC_BASE_URL: the address Claude's cloud must reach, whatever host the app was opened on. */
  app.get("/api/connect", async () => ({ mcp_url: `${d.baseUrl}/mcp`, server_name: "pagadora" }));

  // ---------- shop: the user browses and buys without an agent ----------
  const CATEGORY = z.enum(CATEGORIES);
  app.get("/api/catalog", { preHandler: requireUser }, async (req) => {
    const { category } = z.object({ category: CATEGORY.optional() }).parse(req.query);
    return d.shop.search(category ? { category } : {});
  });
  app.post("/api/shop/quote", { preHandler: requireUser }, async (req) => {
    const b = z.object({ sku: z.string().min(1).max(64), face_value_inr: z.number() }).parse(req.body);
    return d.shop.quote(selfPrincipal(uid(req)), b.sku, b.face_value_inr);
  });
  app.post("/api/shop/orders", { preHandler: requireUser }, async (req) => {
    const b = z.object({ quote_id: z.uuid(), idempotency_key: z.string() }).parse(req.body);
    const order = await d.shop.placeOrder(selfPrincipal(uid(req)), b.quote_id, b.idempotency_key);
    const { rows } = await d.db.query<{ id: string }>("SELECT id FROM approvals WHERE order_id = $1", [order.order_id]);
    return { ...order, approval_id: rows[0]?.id ?? null };
  });

  app.get("/api/agents", { preHandler: requireUser }, async (req) => d.oauth.listGrants(uid(req)));
  app.delete("/api/agents/:id", { preHandler: requireUser }, async (req, reply) => {
    const ok = await d.oauth.revokeGrant(uid(req), z.object({ id: z.uuid() }).parse(req.params).id);
    return ok ? { ok } : reply.code(404).send({ error: "NOT_FOUND" });
  });

  app.get("/api/push/key", async () => ({ publicKey: d.vapidPublicKey ?? null }));
  app.post("/api/push/subscribe", { preHandler: requireUser }, async (req) => {
    const s = z.object({ endpoint: z.url(), keys: z.object({ p256dh: z.string(), auth: z.string() }) }).parse(req.body);
    await d.db.query(
      `INSERT INTO push_subscriptions (user_id, endpoint, keys) VALUES ($1,$2,$3)
       ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, keys = EXCLUDED.keys`, [uid(req), s.endpoint, JSON.stringify(s.keys)]);
    return { ok: true };
  });

  // ---------- Solana Pay transaction request (spec: https://docs.solanapay.com/spec) ----------
  app.get("/pay/:id", async () => ({ label: "Pagadora", icon: `${d.baseUrl}/app/icon.svg` }));
  app.post("/pay/:id", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (req) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const { account } = z.object({ account: z.string().min(32).max(44) }).parse(req.body);
    return d.approvals.transactionFor(id, account, ctx(req, `wallet:${account}`));
  });
}
