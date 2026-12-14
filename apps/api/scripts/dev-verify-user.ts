/**
 * Dev only, until the KYC provider lands in M4: mark the user who owns a wallet as KYC-verified
 * with a PAN on file (so the 1% TDS rate applies). Refuses to run in production.
 *   pnpm --filter @asp/api dev:verify-user <WALLET_ADDRESS>
 */
import { loadConfig } from "../src/config.js";
import { createPool } from "../src/db/pool.js";

const config = loadConfig();
if (config.env.NODE_ENV === "production" || config.env.NODE_ENV === "staging") throw new Error("dev only");
const address = process.argv[2];
if (!address) throw new Error("usage: dev-verify-user <WALLET_ADDRESS>");
const db = createPool(config.env.DATABASE_URL);
const { rows } = await db.query<{ user_id: string }>(
  `UPDATE users SET kyc_status = 'VERIFIED', pan_present = true
     WHERE id = (SELECT user_id FROM wallets WHERE address = $1) RETURNING id AS user_id`, [address]);
console.log(rows[0] ? `verified user ${rows[0].user_id}` : "no user with that wallet: sign in to the app first");
if (rows[0]) await db.query("INSERT INTO audit_log (actor, action, subject) VALUES ('dev-script', 'kyc.dev_override', $1)", [`user:${rows[0].user_id}`]);
await db.end();
