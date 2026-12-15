import { Readable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { createMcpHandler, type AuthInfo } from "@modelcontextprotocol/server";
import type { PlatformPorts, VerifiedToken } from "./ports.js";
import { buildServer } from "./tools.js";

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

export function registerMcp(app: FastifyInstance, o: McpPluginOptions) {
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
}
