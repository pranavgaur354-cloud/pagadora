import { createHash } from "node:crypto";
import { Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import type { CreateOrderTxInput, EscrowGateway, OnChainOrder } from "../src/chain/escrow-gateway.js";

/** In-memory chain: records issued txs; `fund` simulates the wallet landing create_order. */
export class FakeChain implements EscrowGateway {
  orders = new Map<string, OnChainOrder>();
  issued: CreateOrderTxInput[] = [];
  broadcasts: string[] = [];
  private readonly payer = Keypair.generate();

  async buildCreateOrderTx(i: CreateOrderTxInput) {
    this.issued.push(i);
    const tx = new Transaction({ feePayer: this.payer.publicKey, recentBlockhash: "11111111111111111111111111111111" })
      .add(SystemProgram.transfer({ fromPubkey: new PublicKey(i.userWallet), toPubkey: this.payer.publicKey, lamports: Number(i.amountUsdc % 1000n) + 1 }));
    tx.partialSign(this.payer);
    return {
      transaction: tx.serialize({ requireAllSignatures: false }).toString("base64"),
      messageHash: createHash("sha256").update(tx.serializeMessage()).digest(),
    };
  }
  fundedAt = new Map<string, Date>();
  fund(orderId: string, o: OnChainOrder, at = new Date("2026-12-14T10:00:30Z")) { this.orders.set(orderId, o); this.fundedAt.set(orderId, at); }
  async fetchOrders(ids: string[]) {
    return new Map(ids.filter((id) => this.orders.has(id)).map((id) => [id, this.orders.get(id)!]));
  }
  async fundingSignature(id: string) {
    return this.orders.has(id) ? { signature: `sig-${id.slice(0, 8)}`, blockTime: this.fundedAt.get(id) ?? null } : null;
  }
  async broadcast(tx: string) { this.broadcasts.push(tx); return "broadcast-sig"; }
}
