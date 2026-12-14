import Fastify, { type FastifyInstance } from "fastify";
import type { Db } from "./db/pool.js";

/** HTTP surface for M1 is only liveness/readiness; order APIs arrive with the MCP server in M3. */
export function buildApp(deps: { db: Db }): FastifyInstance {
  const app = Fastify({
    logger: { redact: ["req.headers.authorization", "*.code", "*.pin", "*.pan", "*.email", "*.phone"] },
  });
  app.get("/healthz", async () => ({ ok: true }));
  app.get("/readyz", async (_req, reply) => {
    try {
      await deps.db.query("SELECT 1");
      return { ok: true };
    } catch {
      return reply.code(503).send({ ok: false });
    }
  });
  return app;
}
