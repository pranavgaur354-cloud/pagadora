/**
 * Local UI preview: the full app on the asp_test database with a fake chain and one pending
 * approval, so the approval screen can be viewed without a wallet or devnet. Dev only.
 *   pnpm --filter @asp/api preview   then open the printed URL.
 */
import { buildPlatformApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { buildPlatform } from "../src/platform.js";
import { FakeChain } from "../test/fake-chain.js";
import { freshDb, makeAgent, makeUser, TEST_DB_URL } from "../test/helpers.js";

const port = Number(process.env.PORT ?? 3999);
const db = await freshDb();
const platform = buildPlatform(loadConfig({ DATABASE_URL: TEST_DB_URL, NODE_ENV: "test", PUBLIC_BASE_URL: `http://localhost:${port}` }), db, { chain: new FakeChain() });
const userId = await makeUser(db);
const agent = await makeAgent(db, userId, "Claude");
const q = await platform.engine.quote(agent, "amazon-pay", 500);
await platform.engine.placeOrder(agent, q.quote_id, `preview-${Date.now()}`);
const { rows } = await db.query<{ id: string }>("SELECT id FROM approvals ORDER BY created_at DESC LIMIT 1");
// Hold the price longer than 60s so the screen can be inspected.
await db.query("UPDATE approvals SET expires_at = now() + interval '10 minutes' WHERE id = $1", [rows[0]!.id]);
const app = await buildPlatformApp(platform, { logger: false });
await app.listen({ port, host: "127.0.0.1" });
console.log(`approval screen: http://localhost:${port}/app/approve/${rows[0]!.id}`);
