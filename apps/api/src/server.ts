import { buildPlatformApp, startWatcher } from "./app.js";
import { loadConfig } from "./config.js";
import { createPool } from "./db/pool.js";
import { buildPlatform } from "./platform.js";

const config = loadConfig();
const db = createPool(config.env.DATABASE_URL);
const platform = buildPlatform(config, db);
const app = await buildPlatformApp(platform);
const stop = startWatcher(platform);
await app.listen({ port: config.env.PORT, host: "0.0.0.0" });
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, async () => { stop(); await app.close(); await db.end(); process.exit(0); });
