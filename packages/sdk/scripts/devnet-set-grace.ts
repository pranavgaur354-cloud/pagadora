/**
 * Change the devnet config's grace period, keeping its keys and treasury.
 * Usage: pnpm devnet:set-grace 3600   (the program refuses anything under 3,600; REQ-08)
 */
import { Connection } from "@solana/web3.js";
import { EscrowClient } from "../src/index.js";
import { BASE_RPC, platformKeys, send } from "./devnet-common.js";

const secs = Number(process.argv[2]);
if (!Number.isInteger(secs)) throw new Error("usage: devnet-set-grace <seconds>");

const conn = new Connection(BASE_RPC, "confirmed");
const k = platformKeys();
const client = new EscrowClient(conn);
const c = await client.fetchConfig();
if (!c) throw new Error("config not initialised");

await send(conn, [await client.updateConfigIx({
  admin: k.admin.publicKey, treasury: c.treasury,
  settleAuthority: c.settleAuthority, quoteSigner: c.quoteSigner, gracePeriodSecs: secs,
})], [k.admin]);
const after = (await client.fetchConfig())!;
console.log(`grace_period_secs: ${c.gracePeriodSecs.toString()} -> ${after.gracePeriodSecs.toString()}`);
