import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildPlatformApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import type { Db } from "../src/db/pool.js";
import { buildPlatform } from "../src/platform.js";
import { FakeChain } from "./fake-chain.js";
import { freshDb, TEST_DB_URL } from "./helpers.js";

const BASE = "https://pagadora.example";
let db: Db, app: FastifyInstance;
beforeAll(async () => {
  db = await freshDb();
  const config = loadConfig({ DATABASE_URL: TEST_DB_URL, NODE_ENV: "test", PUBLIC_BASE_URL: BASE });
  app = await buildPlatformApp(buildPlatform(config, db, { chain: new FakeChain() }), { logger: false });
});
afterAll(async () => { await app.close(); await db.end(); });

describe("connect an agent", () => {
  it("gives the app the agent address from the server's public URL, not the request's host", async () => {
    const res = await app.inject({ method: "GET", url: "/api/connect", headers: { host: "localhost:3000" } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ mcp_url: `${BASE}/mcp`, server_name: "pagadora" });
  });
});
