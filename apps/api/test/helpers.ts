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
