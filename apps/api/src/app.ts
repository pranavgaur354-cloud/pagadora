import { existsSync } from "node:fs";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import formbody from "@fastify/formbody";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import { registerMcp } from "@asp/mcp";
import type { Db } from "./db/pool.js";
import { registerRoutes } from "./http/routes.js";
import type { Platform } from "./platform.js";

/** Liveness/readiness only (used by tests that don't need the whole platform). */
export function buildApp(deps: { db: Db }): FastifyInstance {
  const app = Fastify({ logger: false });
  registerHealth(app, deps.db);
  return app;
}

function registerHealth(app: FastifyInstance, db: Db) {
  app.get("/healthz", async () => ({ ok: true }));
  app.get("/readyz", async (_req, reply) => {
    try {
      await db.query("SELECT 1");
      return { ok: true };
    } catch {
      return reply.code(503).send({ ok: false });
    }
  });
}

export async function buildPlatformApp(p: Platform, opts: { logger?: boolean } = {}): Promise<FastifyInstance> {
  const env = p.config.env;
  const base = env.PUBLIC_BASE_URL.replace(/\/$/, "");
  const secret = env.SESSION_SECRET ?? (env.NODE_ENV === "production" ? undefined : "dev-only-session-secret-change-me-0123456789");
  if (!secret) throw new Error("SESSION_SECRET is required in production");

  const app = Fastify({
    trustProxy: true,
    logger: opts.logger === false ? false : {
      redact: ["req.headers.authorization", "req.headers.cookie", "*.code", "*.pin", "*.pan", "*.email", "*.phone", "*.access_token", "*.refresh_token"],
    },
  });
  await app.register(cookie, { secret });
  await app.register(formbody);
  await app.register(rateLimit, { global: true, max: 300, timeWindow: "1 minute" }); // per IP
  registerHealth(app, p.db);
  registerRoutes(app, {
    db: p.db, oauth: p.oauth, siws: p.siws, sessions: p.sessions, approvals: p.approvals, baseUrl: base,
    sessionSecret: secret, vapidPublicKey: env.VAPID_PUBLIC_KEY, secureCookies: base.startsWith("https://"),
    shop: { search: (q) => p.ports.searchCatalog(q), quote: (u, sku, v) => p.engine.quote(u, sku, v), placeOrder: (u, q, k) => p.engine.placeOrder(u, q, k) },
  });
  const mcp = registerMcp(app, {
    ports: p.ports, resource: `${base}/mcp`,
    resourceMetadataUrl: `${base}/.well-known/oauth-protected-resource/mcp`, allowedOrigins: [base],
  });
  // Push approve / reject / expire to agents subscribed to the order (they can also poll).
  const stop = p.approvals.onDecision((d) => mcp.orderUpdated(d.orderId));
  app.addHook("onClose", async () => { stop(); });

  const dist = env.MOBILE_DIST ?? path.resolve(import.meta.dirname, "../../mobile/dist");
  if (existsSync(dist)) {
    await app.register(fastifyStatic, { root: dist, prefix: "/app/" });
    app.get("/", (_req, reply) => reply.redirect("/app/", 302));
    // SPA fallback for client-side routes under /app/
    app.setNotFoundHandler((req, reply) => (req.url.startsWith("/app/") ? reply.sendFile("index.html") : reply.code(404).send({ error: "NOT_FOUND" })));
  }
  return app;
}

/** Background funding watcher: pending approvals -> FUNDED / EXPIRED. Moves to BullMQ with the scheduler (M6). */
export function startWatcher(p: Platform, intervalMs = 2000): () => void {
  let running = false;
  const t = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await p.approvals.sweep();
    } catch (e) {
      console.error("approval sweep failed", e);
    } finally {
      running = false;
    }
  }, intervalMs);
  return () => clearInterval(t);
}
