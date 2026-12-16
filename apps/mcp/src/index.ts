import { Readable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { createMcpHandler, type AuthInfo } from "@modelcontextprotocol/server";
import type { PlatformPorts, VerifiedToken } from "./ports.js";
import { buildServer, orderIdFromUri, orderUri } from "./tools.js";

export { orderUri, orderIdFromUri, ORDER_URI_PREFIX } from "./tools.js";
export type { PlatformPorts, Principal, VerifiedToken, CodedError } from "./ports.js";

export interface McpPluginOptions {
  ports: PlatformPorts;
  /** Canonical MCP server URI, e.g. https://pay.example.com/mcp (the token audience). */
  resource: string;
  /** Protected Resource Metadata URL advertised in 401 challenges. */
  resourceMetadataUrl: string;
  /** Allowed browser Origins (agents are usually non-browser and send none). */
  allowedOrigins: string[];
  /** Requests per minute per access token. */
  perTokenPerMinute?: number;
  /** Most order URIs one subscriptions/listen request may name. */
  maxOrdersPerListen?: number;
}

/** What the platform calls to push events to connected agents. */
export interface McpNotifier {
  /** Tell agents subscribed to this order that it changed; they re-read it to see how. */
  orderUpdated(orderId: string): void;
}

/** Fixed-window limiter keyed by token; enough for one instance. Redis-backed in M7. */
function limiter(perMinute: number) {
  const hits = new Map<string, { n: number; reset: number }>();
  return (key: string) => {
    const now = Date.now();
    const h = hits.get(key);
    if (!h || h.reset < now) { hits.set(key, { n: 1, reset: now + 60_000 }); return true; }
    return ++h.n <= perMinute;
  };
}

/**
 * The SDK delivers a resource-updated event to every open stream that named the URI, so
 * ownership has to be checked here, before the listen request reaches it. Returns an error
 * message, or null if every URI is one of this user's orders and the token may read orders.
 */
async function checkListen(body: unknown, t: VerifiedToken, ports: PlatformPorts, max: number): Promise<string | null> {
  const uris = (body as { params?: { notifications?: { resourceSubscriptions?: unknown } } })?.params?.notifications?.resourceSubscriptions;
  if (uris === undefined) return null;
  if (!Array.isArray(uris)) return "resourceSubscriptions must be an array";
  if (uris.length === 0) return null;
  if (!t.scopes.includes("orders:create")) return "this agent was not granted orders:create";
  if (uris.length > max) return `subscribe to at most ${max} orders at once`;
  for (const uri of uris) {
    const id = typeof uri === "string" ? orderIdFromUri(uri) : null;
    if (!id) return `not a Pagadora order URI: ${String(uri).slice(0, 100)}`;
    // getOrderStatus only finds the token user's own orders; same message either way so ids can't be probed.
    const owned = await ports.getOrderStatus(t, id).then(() => true, (e) => { if (ports.isCodedError(e)) return false; throw e; });
    if (!owned) return `order not found: ${uri}`;
  }
  return null;
}

export function registerMcp(app: FastifyInstance, o: McpPluginOptions): McpNotifier {
  const challenge = (error?: string, scope?: string) =>
    `Bearer resource_metadata="${o.resourceMetadataUrl}"` + (error ? `, error="${error}"` : "") + (scope ? `, scope="${scope}"` : "");
  const allow = limiter(o.perTokenPerMinute ?? 60);

  const handler = createMcpHandler(({ authInfo }) => {
    const t = authInfo?.extra?.principal as VerifiedToken | undefined;
    if (!t) throw new Error("unauthenticated request reached the MCP handler");
    return buildServer(o.ports, t);
  }, { legacy: "stateless", onerror: (e) => app.log.warn({ err: e }, "mcp handler error") });

  const methodNotAllowed = async (_req: unknown, reply: { code: (n: number) => { header: (k: string, v: string) => { send: (b: unknown) => unknown } } }) =>
    reply.code(405).header("allow", "POST").send({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null });
  app.get("/mcp", methodNotAllowed);
  app.delete("/mcp", methodNotAllowed);

  app.post("/mcp", async (req, reply) => {
    const origin = req.headers.origin;
    if (origin && !o.allowedOrigins.includes(origin)) return reply.code(403).send({ error: "origin not allowed" });

    const auth = req.headers.authorization;
    const token = auth?.startsWith("Bearer ") ? auth.slice(7).trim() : undefined;
    const verified = token ? await o.ports.verifyAccessToken(token) : null;
    if (!token || !verified) {
      return reply.code(401).header("www-authenticate", challenge(token ? "invalid_token" : undefined, "catalog:read orders:create"))
        .send({ error: "invalid_token", error_description: "a valid access token for this server is required" });
    }
    if (verified.resource.replace(/\/$/, "") !== o.resource.replace(/\/$/, "")) {
      return reply.code(401).header("www-authenticate", challenge("invalid_token")).send({ error: "invalid_token", error_description: "token audience mismatch" });
    }
    if (!allow(verified.grantId)) return reply.code(429).header("retry-after", "60").send({ error: "rate_limited" });

    const body = req.body as { method?: unknown; id?: unknown } | null;
    if (body?.method === "subscriptions/listen") {
      const refused = await checkListen(body, verified, o.ports, o.maxOrdersPerListen ?? 20);
      if (refused) return reply.code(400).send({ jsonrpc: "2.0", id: body.id ?? null, error: { code: -32602, message: refused } });
    }

    const authInfo: AuthInfo = {
      token, clientId: verified.clientId, scopes: verified.scopes, expiresAt: verified.expiresAt,
      resource: new URL(verified.resource), extra: { principal: verified },
    };
    const url = `${req.protocol}://${req.headers.host}${req.url}`;
    const request = new Request(url, {
      method: "POST",
      headers: Object.entries(req.headers).flatMap(([k, v]) => (v === undefined ? [] : [[k, Array.isArray(v) ? v.join(", ") : v]])) as [string, string][],
      body: JSON.stringify(req.body),
    });
    const res = await handler.fetch(request, { authInfo, parsedBody: req.body });
    reply.code(res.status);
    res.headers.forEach((v, k) => { if (k !== "content-length") reply.header(k, v); });
    reply.header("x-accel-buffering", "no");
    // Stream through so SSE responses are not buffered.
    return reply.send(res.body ? Readable.fromWeb(res.body as import("node:stream/web").ReadableStream) : null);
  });

  // Open listen streams would otherwise hold the server open on shutdown.
  app.addHook("onClose", async () => { await handler.close(); });

  return { orderUpdated: (orderId) => handler.notify.resourceUpdated(orderUri(orderId)) };
}
