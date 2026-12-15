import { readFileSync } from "node:fs";
import { Keypair, type PublicKey, type Transaction } from "@solana/web3.js";

/**
 * A platform key. Production implementations sign inside a KMS/HSM (spec §5.12); the private
 * key never enters this process.
 */
export interface TxSigner {
  readonly publicKey: PublicKey;
  partialSign(tx: Transaction): Promise<void>;
}

/** Dev/devnet only: a keypair file outside the repo. Refuses to load in production. */
export class FileKeypairSigner implements TxSigner {
  private readonly kp: Keypair;
  constructor(path: string, env: string) {
    if (env === "production") throw new Error("file keypairs are not allowed in production; use a KMS signer");
    this.kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, "utf8"))));
  }
  get publicKey() {
    return this.kp.publicKey;
  }
  async partialSign(tx: Transaction) {
    tx.partialSign(this.kp);
  }
}
