import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import type { Db } from "./pool.js";
import { withTx } from "./pool.js";

export const MIGRATIONS_DIR = fileURLToPath(new URL("../../../../infra/migrations", import.meta.url));

/** Apply each *.sql in lexical order exactly once, each in its own transaction. */
export async function migrate(db: Db, dir = MIGRATIONS_DIR): Promise<string[]> {
  await db.query(`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  const applied: string[] = [];
  for (const name of files) {
    const sql = await readFile(path.join(dir, name), "utf8");
    const did = await withTx(db, async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock(724501)");
      const { rowCount } = await tx.query("SELECT 1 FROM schema_migrations WHERE name = $1", [name]);
      if (rowCount) return false;
      await tx.query(sql);
      await tx.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
      return true;
    });
    if (did) applied.push(name);
  }
  return applied;
}
