import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createPool } from "./db/pool.js";

const config = loadConfig();
const db = createPool(config.env.DATABASE_URL);
const app = buildApp({ db });
await app.listen({ port: config.env.PORT, host: "0.0.0.0" });
