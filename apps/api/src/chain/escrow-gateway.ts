import { createHash } from "node:crypto";
import { EscrowClient, orderIdFromUuid, orderPda, type OrderAccount } from "@asp/sdk";
import { Connection, PublicKey, Transaction } from "@solana/web3.js";
import type { TxSigner } from "./signer.js";

export interface CreateOrderTxInput {
  orderId: string;
  userWallet: string;
  amountUsdc: bigint;
  quoteHash: Buffer;
  quoteExpiry: Date;
}

export interface OnChainOrder {
  user: string;
  amountUsdc: bigint;
  quoteHash: Buffer;
  status: OrderAccount["status"];
}

/** The platform's view of the escrow program. Swappable for tests. */
export interface EscrowGateway {
  /** Base64 create_order tx, signed by payer + quote signer, awaiting the user's signature. */
  buildCreateOrderTx(i: CreateOrderTxInput): Promise<{ transaction: string; messageHash: Buffer }>;
  fetchOrders(orderIds: string[]): Promise<Map<string, OnChainOrder>>;
  /** The create_order tx and when the chain accepted it. */
  fundingSignature(orderId: string): Promise<{ signature: string; blockTime: Date | null } | null>;
  broadcast(signedTxBase64: string): Promise<string>;
}

export class SolanaEscrowGateway implements EscrowGateway {
  private readonly client: EscrowClient;
  constructor(
    private readonly conn: Connection,
    private readonly usdcMint: PublicKey,
    private readonly payer: TxSigner,
    private readonly quoteSigner: TxSigner,
  ) {
    this.client = new EscrowClient(conn);
  }

  async buildCreateOrderTx(i: CreateOrderTxInput) {
    const tx: Transaction = await this.client.createOrderTx({
      orderId: orderIdFromUuid(i.orderId), user: new PublicKey(i.userWallet), payer: this.payer.publicKey,
      quoteSigner: this.quoteSigner.publicKey, usdcMint: this.usdcMint, amountUsdc: i.amountUsdc,
      quoteHash: i.quoteHash, quoteExpiryUnix: Math.floor(i.quoteExpiry.getTime() / 1000),
    });
    tx.recentBlockhash = (await this.conn.getLatestBlockhash("confirmed")).blockhash;
    await this.payer.partialSign(tx);
    await this.quoteSigner.partialSign(tx);
    const message = tx.serializeMessage();
    return {
      transaction: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"),
      messageHash: createHash("sha256").update(message).digest(),
    };
  }

  async fetchOrders(orderIds: string[]) {
    const out = new Map<string, OnChainOrder>();
    await Promise.all(orderIds.map(async (id) => {
      const o = await this.client.fetchOrder(orderIdFromUuid(id));
      if (o) out.set(id, { user: o.user.toBase58(), amountUsdc: o.amountUsdc, quoteHash: Buffer.from(o.quoteHash), status: o.status });
    }));
    return out;
  }

  async fundingSignature(orderId: string) {
    const sigs = await this.conn.getSignaturesForAddress(orderPda(orderIdFromUuid(orderId)), { limit: 20 }, "confirmed");
    const first = sigs.at(-1); // oldest = the create_order tx
    if (!first) return null;
    return { signature: first.signature, blockTime: first.blockTime ? new Date(first.blockTime * 1000) : null };
  }

  async broadcast(signedTxBase64: string) {
    return this.conn.sendRawTransaction(Buffer.from(signedTxBase64, "base64"), { preflightCommitment: "confirmed" });
  }
}
