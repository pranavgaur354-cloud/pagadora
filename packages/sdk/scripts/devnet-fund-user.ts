/**
 * Dev only: give a phone wallet test USDC on devnet so it can approve orders.
 *   pnpm --filter @asp/sdk devnet:fund-user <WALLET_ADDRESS> [usdc=50]
 * The platform pays SOL fees for create_order, so the wallet needs no SOL.
 */
import { Connection, PublicKey } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, createMintToInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { BASE_RPC, platformKeys, readState, send } from "./devnet-common.js";

const [address, amount = "50"] = process.argv.slice(2);
if (!address) throw new Error("usage: devnet-fund-user <WALLET_ADDRESS> [usdc]");
const wallet = new PublicKey(address);
const micro = BigInt(Math.round(Number(amount) * 1e6));
if (micro <= 0n || micro > 1_000_000_000n) throw new Error("amount must be between 0 and 1000 USDC");

const conn = new Connection(BASE_RPC, "confirmed");
const { admin, mintAuthority } = platformKeys();
const mint = new PublicKey(readState().usdcMint);
const ata = getAssociatedTokenAddressSync(mint, wallet, true);
const sig = await send(conn, [
  createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, ata, wallet, mint),
  createMintToInstruction(mint, ata, mintAuthority.publicKey, micro),
], [admin, mintAuthority]);
console.log(`minted ${amount} test USDC to ${address} (${ata.toBase58()}): ${sig}`);
