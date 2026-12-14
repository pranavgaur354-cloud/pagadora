/**
 * Client for the order_escrow program on the Solana base layer and a MagicBlock ephemeral
 * rollup (ER). Key handling is the caller's: pass public keys in, sign the returned
 * transactions with KMS-backed signers (platform) or the user's wallet.
 */
import { Program, type Provider } from "@anchor-lang/core";
import BN from "bn.js";
import { DELEGATION_PROGRAM_ID, MAGIC_CONTEXT_ID, MAGIC_PROGRAM_ID } from "@magicblock-labs/ephemeral-rollups-sdk";
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { Connection, PublicKey, Transaction, type TransactionInstruction } from "@solana/web3.js";
import idlJson from "./idl/order_escrow.json" with { type: "json" };
import type { OrderEscrow } from "./idl/order_escrow.js";

export const PROGRAM_ID = new PublicKey(idlJson.address);
export { DELEGATION_PROGRAM_ID };

export type OrderStatus = "funded" | "fulfilling" | "fulfilled" | "failed" | "settled" | "refunded" | "expired";
export type FulfilmentStatus = "fulfilling" | "fulfilled" | "failed";

export interface OrderAccount {
  orderId: Uint8Array;
  user: PublicKey;
  amountUsdc: bigint;
  quoteHash: Uint8Array;
  quoteExpiry: number;
  status: OrderStatus;
  treasuryVault: PublicKey;
  rentPayer: PublicKey;
}

const enc = (s: string) => new TextEncoder().encode(s);

/** 16-byte order id from the off-chain order UUID, so on-chain and DB ids are the same value. */
export function orderIdFromUuid(uuid: string): Uint8Array {
  const hex = uuid.replace(/-/g, "");
  if (!/^[0-9a-f]{32}$/i.test(hex)) throw new Error(`not a UUID: ${uuid}`);
  return Uint8Array.from(hex.match(/../g)!.map((b) => parseInt(b, 16)));
}

export function configPda(programId = PROGRAM_ID): PublicKey {
  return PublicKey.findProgramAddressSync([enc("config")], programId)[0];
}
export function orderPda(orderId: Uint8Array, programId = PROGRAM_ID): PublicKey {
  return PublicKey.findProgramAddressSync([enc("order"), orderId], programId)[0];
}
export function escrowPda(orderId: Uint8Array, programId = PROGRAM_ID): PublicKey {
  return PublicKey.findProgramAddressSync([enc("escrow"), orderId], programId)[0];
}
export function delegationPdas(pda: PublicKey, programId = PROGRAM_ID) {
  return {
    bufferPda: PublicKey.findProgramAddressSync([enc("buffer"), pda.toBytes()], programId)[0],
    delegationRecordPda: PublicKey.findProgramAddressSync([enc("delegation"), pda.toBytes()], DELEGATION_PROGRAM_ID)[0],
    delegationMetadataPda: PublicKey.findProgramAddressSync([enc("delegation-metadata"), pda.toBytes()], DELEGATION_PROGRAM_ID)[0],
  };
}

const toAnchorStatus = (s: FulfilmentStatus) => ({ [s]: {} }) as never;

export interface ConfigParams {
  settleAuthority: PublicKey;
  quoteSigner: PublicKey;
  gracePeriodSecs: number;
}

export class EscrowClient {
  readonly program: Program<OrderEscrow>;

  constructor(readonly base: Connection, readonly er?: Connection) {
    // Instruction building and decoding only need a connection; signing happens elsewhere.
    this.program = new Program<OrderEscrow>(idlJson as OrderEscrow, { connection: base } as Provider);
  }

  get programId(): PublicKey {
    return this.program.programId;
  }

  // ---------- config ----------

  initializeConfigIx(a: { admin: PublicKey; usdcMint: PublicKey; treasury: PublicKey } & ConfigParams) {
    return this.program.methods
      .initializeConfig({ settleAuthority: a.settleAuthority, quoteSigner: a.quoteSigner, gracePeriodSecs: new BN(a.gracePeriodSecs) })
      .accountsPartial({ admin: a.admin, config: configPda(this.programId), usdcMint: a.usdcMint, treasury: a.treasury })
      .instruction();
  }

  updateConfigIx(a: { admin: PublicKey; treasury: PublicKey } & ConfigParams) {
    return this.program.methods
      .updateConfig({ settleAuthority: a.settleAuthority, quoteSigner: a.quoteSigner, gracePeriodSecs: new BN(a.gracePeriodSecs) })
      .accountsPartial({ admin: a.admin, config: configPda(this.programId), treasury: a.treasury })
      .instruction();
  }

  async fetchConfig() {
    return this.program.account.config.fetchNullable(configPda(this.programId));
  }

  // ---------- orders (base layer) ----------

  /**
   * Unsigned create_order transaction. Needs three signatures: payer (platform fee payer),
   * quoteSigner (platform, attests the quote) and user (the approval). For Solana Pay the
   * server partially signs payer + quoteSigner and returns it for the user's wallet.
   */
  async createOrderTx(a: {
    orderId: Uint8Array; user: PublicKey; payer: PublicKey; quoteSigner: PublicKey; usdcMint: PublicKey;
    amountUsdc: bigint; quoteHash: Uint8Array; quoteExpiryUnix: number; userToken?: PublicKey;
  }): Promise<Transaction> {
    if (a.orderId.length !== 16) throw new Error("orderId must be 16 bytes");
    if (a.quoteHash.length !== 32) throw new Error("quoteHash must be 32 bytes");
    const ix = await this.program.methods
      .createOrder([...a.orderId], new BN(a.amountUsdc.toString()), [...a.quoteHash], new BN(a.quoteExpiryUnix))
      .accountsPartial({
        payer: a.payer, user: a.user, quoteSigner: a.quoteSigner, config: configPda(this.programId),
        mint: a.usdcMint, userToken: a.userToken ?? getAssociatedTokenAddressSync(a.usdcMint, a.user),
        order: orderPda(a.orderId, this.programId), escrow: escrowPda(a.orderId, this.programId),
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .instruction();
    const tx = new Transaction().add(ix);
    tx.feePayer = a.payer;
    return tx;
  }

  /** Works on either layer: send to the ER while the order is delegated, else to the base layer. */
  setStatusIx(orderId: Uint8Array, settleAuthority: PublicKey, status: FulfilmentStatus) {
    return this.program.methods
      .setStatus(toAnchorStatus(status))
      .accountsPartial({ settleAuthority, config: configPda(this.programId), order: orderPda(orderId, this.programId) })
      .instruction();
  }

  async settleIx(a: { orderId: Uint8Array; settleAuthority: PublicKey; usdcMint: PublicKey }) {
    const order = await this.fetchOrder(a.orderId);
    if (!order) throw new Error("order not found on base layer (still delegated?)");
    return this.program.methods.settleOrder()
      .accountsPartial({
        settleAuthority: a.settleAuthority, config: configPda(this.programId), order: orderPda(a.orderId, this.programId),
        mint: a.usdcMint, escrow: escrowPda(a.orderId, this.programId), treasury: order.treasuryVault,
        rentPayer: order.rentPayer, tokenProgram: TOKEN_PROGRAM_ID,
      })
      .instruction();
  }

  /** refund_order (settle authority) or, with `expire`, the permissionless expire_order. */
  async refundIx(a: { orderId: Uint8Array; caller: PublicKey; usdcMint: PublicKey; expire?: boolean; userToken?: PublicKey }) {
    const order = await this.fetchOrder(a.orderId);
    if (!order) throw new Error("order not found on base layer (still delegated?)");
    const builder = a.expire ? this.program.methods.expireOrder() : this.program.methods.refundOrder();
    return builder
      .accountsPartial({
        caller: a.caller, config: configPda(this.programId), order: orderPda(a.orderId, this.programId),
        mint: a.usdcMint, escrow: escrowPda(a.orderId, this.programId),
        userToken: a.userToken ?? getAssociatedTokenAddressSync(a.usdcMint, order.user),
        rentPayer: order.rentPayer, tokenProgram: TOKEN_PROGRAM_ID,
      })
      .instruction();
  }

  // ---------- ephemeral rollup ----------

  /** Base layer: delegate the Order PDA to an ER validator (identity from the ER's getIdentity). */
  delegateIx(orderId: Uint8Array, payer: PublicKey, validator?: PublicKey) {
    const pda = orderPda(orderId, this.programId);
    return this.program.methods
      .delegateOrder(validator ?? null)
      .accountsPartial({ payer, config: configPda(this.programId), pda, ...delegationPdas(pda, this.programId) })
      .instruction();
  }

  /** ER: commit order state to the base layer and give ownership back to this program. */
  undelegateIx(orderId: Uint8Array, payer: PublicKey) {
    return this.program.methods.undelegateOrder()
      .accountsPartial({
        payer, config: configPda(this.programId), order: orderPda(orderId, this.programId),
        magicProgram: MAGIC_PROGRAM_ID, magicContext: MAGIC_CONTEXT_ID,
      })
      .instruction();
  }

  // ---------- reads ----------

  async fetchOrder(orderId: Uint8Array, layer: "base" | "er" = "base"): Promise<OrderAccount | null> {
    const conn = layer === "er" ? this.requireEr() : this.base;
    const info = await conn.getAccountInfo(orderPda(orderId, this.programId));
    if (!info || !info.owner.equals(this.programId)) return null;
    const raw = this.program.coder.accounts.decode("order", info.data);
    return {
      orderId: Uint8Array.from(raw.orderId), user: raw.user, amountUsdc: BigInt(raw.amountUsdc.toString()),
      quoteHash: Uint8Array.from(raw.quoteHash), quoteExpiry: raw.quoteExpiry.toNumber(),
      status: Object.keys(raw.status)[0] as OrderStatus, treasuryVault: raw.treasuryVault, rentPayer: raw.rentPayer,
    };
  }

  async isDelegated(orderId: Uint8Array): Promise<boolean> {
    const info = await this.base.getAccountInfo(orderPda(orderId, this.programId));
    return !!info && info.owner.equals(DELEGATION_PROGRAM_ID);
  }

  /** Poll the base layer until the order is owned by this program again (commit landed). */
  async waitForUndelegation(orderId: Uint8Array, { timeoutMs = 60_000, intervalMs = 1_000 } = {}): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const info = await this.base.getAccountInfo(orderPda(orderId, this.programId), "confirmed");
      if (info?.owner.equals(this.programId)) return;
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    throw new Error("timed out waiting for undelegation to land on the base layer");
  }

  /** Validator identity of the connected ER, used to pin delegation to that validator. */
  async erIdentity(): Promise<PublicKey> {
    const res = await fetch(this.requireEr().rpcEndpoint, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getIdentity" }),
    });
    const body = (await res.json()) as { result?: { identity: string }; error?: unknown };
    if (!body.result) throw new Error(`getIdentity failed: ${JSON.stringify(body.error)}`);
    return new PublicKey(body.result.identity);
  }

  private requireEr(): Connection {
    if (!this.er) throw new Error("no ephemeral rollup connection configured");
    return this.er;
  }
}

export type { TransactionInstruction };
