import { readFileSync, existsSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { Connection, Keypair, sendAndConfirmTransaction, Transaction, type TransactionInstruction } from "@solana/web3.js";

export const BASE_RPC = process.env.BASE_RPC ?? "https://api.devnet.solana.com";
/** Asia ER: closest to India. Override with ER_RPC. */
export const ER_RPC = process.env.ER_RPC ?? "https://devnet-as.magicblock.app";
export const DEVNET_FILE = path.resolve(import.meta.dirname, "../../../infra/devnet.json");
const KEY_DIR = path.join(homedir(), ".config", "asp-devnet"); // outside the repo, never committed

export interface DevnetState { programId: string; usdcMint: string; treasury: string; vaultOwner: string; erRpc: string }

export function loadKeypair(file: string): Keypair {
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(file, "utf8"))));
}

/** Dev-only file keys. In staging/mainnet these are KMS signers (spec §5.12). */
export function platformKeys() {
  mkdirSync(KEY_DIR, { recursive: true, mode: 0o700 });
  const get = (name: string) => {
    const f = path.join(KEY_DIR, `${name}.json`);
    if (!existsSync(f)) writeFileSync(f, JSON.stringify([...Keypair.generate().secretKey]), { mode: 0o600 });
    return loadKeypair(f);
  };
  return {
    admin: loadKeypair(path.join(homedir(), ".config/solana/id.json")), // funded wallet: deploys, pays
    settle: get("settle-authority"),
    quoter: get("quote-signer"),
    mintAuthority: get("test-usdc-mint-authority"),
  };
}

export function readState(): DevnetState {
  return JSON.parse(readFileSync(DEVNET_FILE, "utf8"));
}
export function writeState(s: DevnetState) {
  writeFileSync(DEVNET_FILE, JSON.stringify(s, null, 2) + "\n");
}

export async function send(conn: Connection, ixs: TransactionInstruction[], signers: Keypair[]) {
  const tx = new Transaction().add(...ixs);
  return sendAndConfirmTransaction(conn, tx, signers, { commitment: "confirmed", skipPreflight: false });
}
