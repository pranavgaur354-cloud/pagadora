import { createHash } from "node:crypto";
import { Transaction } from "@solana/web3.js";
import type { Db } from "../db/pool.js";
import { withTx } from "../db/pool.js";
import { DomainError } from "../errors.js";
import type { EscrowGateway, OnChainOrder } from "../chain/escrow-gateway.js";
import { transitionOrder } from "../orders/order-service.js";

export interface AuditContext {
  actor: string;
  ip?: string | undefined;
  userAgent?: string | undefined;
}

interface ApprovalRow {
  id: string;
  order_id: string;
  user_id: string;
  status: "PENDING" | "APPROVED" | "REJECTED" | "EXPIRED";
  expires_at: Date;
  summary: Record<string, unknown>;
  total_usdc: string;
  quote_hash: Buffer;
  issued_message_hash: Buffer | null;
}

/** Seconds past quote expiry before we treat an approval as expired: covers chain clock skew. */
export const EXPIRY_BUFFER_MS = 30_000;

/** An approval request was decided. Emitted only after the change is committed. */
export interface ApprovalDecision {
  approvalId: string;
  orderId: string;
  userId: string;
  status: "APPROVED" | "REJECTED" | "EXPIRED";
}

export class ApprovalService {
  private readonly listeners = new Set<(d: ApprovalDecision) => void>();

  constructor(private readonly db: Db, private readonly chain: EscrowGateway, private readonly now: () => Date) {}

  /** Subscribe to decisions (e.g. to notify the agent). Returns an unsubscribe function. */
  onDecision(fn: (d: ApprovalDecision) => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  private emit(a: ApprovalRow, status: ApprovalDecision["status"]) {
    const d = { approvalId: a.id, orderId: a.order_id, userId: a.user_id, status };
    // A failing listener must not undo or block a decision that is already committed.
    for (const fn of this.listeners) { try { fn(d); } catch { /* notification is best-effort; agents can still poll */ } }
  }

  private async load(id: string): Promise<ApprovalRow> {
    const { rows } = await this.db.query<ApprovalRow>(
      `SELECT a.id, a.order_id, o.user_id, a.status, a.expires_at, a.summary, q.total_usdc::text, q.quote_hash, a.issued_message_hash
         FROM approvals a JOIN orders o ON o.id = a.order_id JOIN quotes q ON q.id = o.quote_id
        WHERE a.id = $1`, [id]);
    if (!rows[0]) throw new DomainError("NOT_FOUND", "approval not found");
    return rows[0];
  }

  async audit(action: string, subject: string, ctx: AuditContext, detail: Record<string, unknown> = {}) {
    await this.db.query("INSERT INTO audit_log (actor, action, subject, detail, ip) VALUES ($1,$2,$3,$4,$5)",
      [ctx.actor, action, subject, JSON.stringify({ ...detail, user_agent: ctx.userAgent }), ctx.ip ?? null]);
  }

  /** Public view for the approval page (capability URL; the action itself needs the wallet). */
  async view(id: string) {
    const a = await this.load(id);
    return { id: a.id, status: a.status, expires_at: a.expires_at.toISOString(), summary: a.summary };
  }

  async listPending(userId: string) {
    const { rows } = await this.db.query(
      `SELECT a.id, a.status, a.expires_at, a.summary FROM approvals a JOIN orders o ON o.id = a.order_id
        WHERE o.user_id = $1 AND a.status = 'PENDING' AND a.expires_at > $2 ORDER BY a.created_at DESC`,
      [userId, this.now()]);
    return rows;
  }

  /**
   * Solana Pay transaction request (POST /pay/:id). Binds the tx to a wallet the user linked;
   * re-requests return a fresh tx for the same order id, which can only be funded once on-chain.
   */
  async transactionFor(id: string, account: string, ctx: AuditContext) {
    const a = await this.load(id);
    if (a.status !== "PENDING") throw new DomainError("APPROVAL_CLOSED", `this request is ${a.status.toLowerCase()}`);
    if (this.now() >= a.expires_at) throw new DomainError("QUOTE_EXPIRED", "this request has expired; ask your agent for a new quote");
    const w = await this.db.query("SELECT 1 FROM wallets WHERE user_id = $1 AND address = $2", [a.user_id, account]);
    if (!w.rowCount) throw new DomainError("WALLET_NOT_LINKED", "use the wallet you signed in to Pagadora with");

    const { transaction, messageHash } = await this.chain.buildCreateOrderTx({
      orderId: a.order_id, userWallet: account, amountUsdc: BigInt(a.total_usdc), quoteHash: a.quote_hash, quoteExpiry: a.expires_at,
    });
    await this.db.query(
      `UPDATE approvals SET presented_at = $2, presented_wallet = $3, issued_message_hash = $4, device = $5, ip = $6 WHERE id = $1`,
      [id, this.now(), account, messageHash, ctx.userAgent ?? null, ctx.ip ?? null]);
    await this.audit("approval.presented", `approval:${id}`, ctx, { wallet: account, order_id: a.order_id });
    const s = a.summary as { item: string; face_value_inr: number; total_usdc: string; agent: { name: string } | null };
    return { transaction, message: `${s.item} ₹${s.face_value_inr} for ${s.total_usdc} USDC${s.agent ? ` (requested by ${s.agent.name})` : ""}` };
  }

  /** In-app wallets: the app signs via Wallet Standard and hands us the tx. We only relay the tx we issued. */
  async submitSigned(id: string, signedTxBase64: string, ctx: AuditContext): Promise<string> {
    const a = await this.load(id);
    if (a.status !== "PENDING") throw new DomainError("APPROVAL_CLOSED", `this request is ${a.status.toLowerCase()}`);
    const tx = Transaction.from(Buffer.from(signedTxBase64, "base64"));
    const hash = createHash("sha256").update(tx.serializeMessage()).digest();
    if (!a.issued_message_hash || !hash.equals(a.issued_message_hash)) {
      await this.audit("approval.tampered_tx", `approval:${id}`, ctx);
      throw new DomainError("INVALID_INPUT", "transaction does not match the one issued for this approval");
    }
    const sig = await this.chain.broadcast(signedTxBase64);
    await this.audit("approval.submitted", `approval:${id}`, ctx, { signature: sig });
    return sig;
  }

  async reject(id: string, userId: string, ctx: AuditContext) {
    const a = await this.load(id);
    if (a.user_id !== userId) throw new DomainError("NOT_FOUND", "approval not found");
    if (a.status !== "PENDING") throw new DomainError("APPROVAL_CLOSED", `this request is ${a.status.toLowerCase()}`);
    // If the wallet already funded it, rejection is too late: it settles or gets refunded instead.
    const onChain = (await this.chain.fetchOrders([a.order_id])).get(a.order_id);
    if (onChain) return this.reconcile([a], new Map([[a.order_id, onChain]]));
    await this.close(a, "REJECTED", ctx, "rejected by user");
  }

  private async close(a: ApprovalRow, status: "REJECTED" | "EXPIRED", ctx: AuditContext, reason: string) {
    const updated = await this.db.query(
      "UPDATE approvals SET status = $2, decided_at = $3, reason = $4 WHERE id = $1 AND status = 'PENDING'",
      [a.id, status, this.now(), reason]);
    if (!updated.rowCount) return;
    await transitionOrder(this.db, { orderId: a.order_id, to: "EXPIRED", actor: ctx.actor, now: this.now(), detail: { reason } });
    await this.audit(`approval.${status.toLowerCase()}`, `approval:${a.id}`, ctx, { order_id: a.order_id, reason });
    this.emit(a, status);
  }

  /**
   * Funding watcher tick: pending approvals whose order now exists on-chain become APPROVED and
   * the order FUNDED; ones well past expiry with nothing on-chain become EXPIRED.
   */
  async sweep(): Promise<{ funded: number; expired: number; mismatched: number }> {
    const { rows } = await this.db.query<ApprovalRow>(
      `SELECT a.id, a.order_id, o.user_id, a.status, a.expires_at, a.summary, q.total_usdc::text, q.quote_hash, a.issued_message_hash
         FROM approvals a JOIN orders o ON o.id = a.order_id JOIN quotes q ON q.id = o.quote_id
        WHERE a.status = 'PENDING' ORDER BY a.expires_at LIMIT 200`);
    if (!rows.length) return { funded: 0, expired: 0, mismatched: 0 };
    const onChain = await this.chain.fetchOrders(rows.map((r) => r.order_id));
    return this.reconcile(rows, onChain);
  }

  private async reconcile(rows: ApprovalRow[], onChain: Map<string, OnChainOrder>) {
    const out = { funded: 0, expired: 0, mismatched: 0 };
    const chainCtx = { actor: "chain" };
    for (const a of rows) {
      const o = onChain.get(a.order_id);
      if (o) {
        const linked = await this.db.query("SELECT 1 FROM wallets WHERE user_id = $1 AND address = $2", [a.user_id, o.user]);
        if (o.amountUsdc !== BigInt(a.total_usdc) || !o.quoteHash.equals(a.quote_hash) || !linked.rowCount) {
          // Should be impossible (we build and co-sign the tx). Flag for compliance review; refund via admin.
          await this.audit("approval.onchain_mismatch", `approval:${a.id}`, chainCtx, { order_id: a.order_id, onchain_user: o.user });
          out.mismatched++;
          continue;
        }
        const funding = await this.chain.fundingSignature(a.order_id);
        const sig = funding?.signature ?? null;
        const done = await withTx(this.db, async (tx) => {
          const u = await tx.query(
            "UPDATE approvals SET status = 'APPROVED', decided_at = $2, signature = $3 WHERE id = $1 AND status = 'PENDING'",
            [a.id, this.now(), sig]);
          return (u.rowCount ?? 0) > 0;
        });
        if (!done) continue;
        // The program only accepts create_order before quote expiry (chain clock), so the
        // stale-price check uses the block time, not when this watcher noticed.
        await transitionOrder(this.db, {
          orderId: a.order_id, to: "FUNDED", actor: "chain", now: this.now(),
          occurredAt: funding?.blockTime ?? this.now(), detail: { signature: sig, wallet: o.user },
        });
        await this.db.query("UPDATE orders SET escrow_tx_sig = $2 WHERE id = $1", [a.order_id, sig]);
        await this.audit("approval.approved", `approval:${a.id}`, chainCtx, { order_id: a.order_id, signature: sig, wallet: o.user });
        this.emit(a, "APPROVED");
        out.funded++;
      } else if (this.now().getTime() > a.expires_at.getTime() + EXPIRY_BUFFER_MS) {
        await this.close(a, "EXPIRED", chainCtx, "not approved before quote expiry");
        out.expired++;
      }
    }
    return out;
  }
}
