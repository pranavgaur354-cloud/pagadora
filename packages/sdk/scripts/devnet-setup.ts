/**
 * One-time devnet bootstrap, after `anchor deploy --provider.cluster devnet`:
 * creates a 6-decimal test USDC mint (Circle's devnet USDC can't be minted freely), a treasury
 * token account standing in for the Squads vault ATA (wired to Squads in M6), and the config.
 */
import { Connection, Keypair, SystemProgram } from "@solana/web3.js";
import { createMint, createAccount } from "@solana/spl-token";
import { EscrowClient, PROGRAM_ID } from "../src/index.js";
import { BASE_RPC, ER_RPC, platformKeys, send, writeState } from "./devnet-common.js";

const conn = new Connection(BASE_RPC, "confirmed");
const k = platformKeys();
const client = new EscrowClient(conn);

if (await client.fetchConfig()) {
  console.log("config already initialised", (await client.fetchConfig())!);
  process.exit(0);
}
// Platform keys need a little SOL for fees on the ER / base layer.
await send(conn, [k.settle, k.quoter].map((kp) =>
  SystemProgram.transfer({ fromPubkey: k.admin.publicKey, toPubkey: kp.publicKey, lamports: 50_000_000 })), [k.admin]);

const usdcMint = await createMint(conn, k.admin, k.mintAuthority.publicKey, null, 6);
const vaultOwner = Keypair.generate().publicKey;
const treasury = await createAccount(conn, k.admin, usdcMint, vaultOwner, Keypair.generate());
await send(conn, [await client.initializeConfigIx({
  admin: k.admin.publicKey, usdcMint, treasury,
  settleAuthority: k.settle.publicKey, quoteSigner: k.quoter.publicKey,
  gracePeriodSecs: 3_600, // program minimum (REQ-03); the devnet expiry test then waits an hour
})], [k.admin]);

writeState({ programId: PROGRAM_ID.toBase58(), usdcMint: usdcMint.toBase58(), treasury: treasury.toBase58(), vaultOwner: vaultOwner.toBase58(), erRpc: ER_RPC });
console.log("devnet ready", { usdcMint: usdcMint.toBase58(), treasury: treasury.toBase58() });
