import { createPool, type Db } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";

export const TEST_DB_URL = process.env.TEST_DATABASE_URL ?? "postgres://asp:asp@localhost:5433/asp_test";

/** Fresh schema per test file: drop everything, re-run migrations. */
export async function freshDb(): Promise<Db> {
  const db = createPool(TEST_DB_URL);
  await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await migrate(db);
  return db;
}

export async function makeUser(db: Db, panPresent = true): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    "INSERT INTO users (pan_present, kyc_status) VALUES ($1, 'VERIFIED') RETURNING id", [panPresent]);
  return rows[0]!.id;
}

import { CatalogService, FakeVoucherProvider } from "../src/catalog/catalog.js";
import { FixedRateProvider } from "../src/fx/rates.js";
import { LimitsService } from "../src/limits/limits.js";
import { OrderEngine, type Notifier, type Principal } from "../src/orders/engine.js";
import { PricingConfigSchema, TaxConfigSchema } from "../src/config.js";

export const LIMITS = {
  default: { perOrderPaise: 1_000_000n, dailyPaise: 2_500_000n, monthlyPaise: 10_000_000n },
  firstOrder: { perOrderPaise: 200_000n, dailyPaise: 200_000n, monthlyPaise: 200_000n },
};

export async function makeAgent(db: Db, userId: string, name = "Test Agent"): Promise<Principal> {
  const c = await db.query<{ id: string }>(
    "INSERT INTO agent_clients (client_id, name, redirect_uris) VALUES ($1, $2, $3) RETURNING id",
    [`client-${Math.random()}`, name, ["http://127.0.0.1/cb"]]);
  const g = await db.query<{ id: string }>(
    "INSERT INTO oauth_grants (user_id, agent_client_id, scopes) VALUES ($1, $2, $3) RETURNING id",
    [userId, c.rows[0]!.id, ["catalog:read", "orders:create"]]);
  return { userId, grantId: g.rows[0]!.id, agentClientId: c.rows[0]!.id, agentName: name, scopes: ["catalog:read", "orders:create"] };
}

export function makeEngine(db: Db, opts: { now?: () => Date; notifier?: Notifier; secondaryRate?: bigint } = {}) {
  return new OrderEngine({
    db, catalog: new CatalogService(new FakeVoucherProvider()),
    primaryRate: new FixedRateProvider("primary", 8_850n),
    secondaryRate: new FixedRateProvider("secondary", opts.secondaryRate ?? 8_860n),
    limits: new LimitsService(LIMITS), notifier: opts.notifier ?? { async approvalRequested() {} },
    tax: TaxConfigSchema.parse({}), pricing: PricingConfigSchema.parse({}),
    now: opts.now ?? (() => new Date()),
  });
}
