import type { Db, Tx } from "../db/pool.js";
import { withTx } from "../db/pool.js";
import { assertTransition, type OrderStatus } from "../domain/order-state-machine.js";
import { assertBalanced, postingsFor, type OrderAmounts } from "../ledger/postings.js";
import { isQuoteExpired, type QuoteBreakdown } from "../pricing/quote.js";
import { financialPeriod } from "../tax/tds.js";
import { randomUUID } from "node:crypto";

export class QuoteExpiredError extends Error { readonly code = "QUOTE_EXPIRED"; }
export class OrderNotFoundError extends Error { readonly code = "ORDER_NOT_FOUND"; }

export async function saveQuote(db: Db | Tx, q: QuoteBreakdown, taxSnapshot: unknown): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO quotes (user_id, sku, item_inr, fee_inr, gst_inr, tds_inr, tds_rate_bps, gross_inr, total_usdc,
                         rate_paise_per_usdc, tax_config, quote_hash, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
    [q.userId, q.sku, q.itemPaise, q.feePaise, q.gstPaise, q.tdsPaise, q.tdsRateBps, q.grossPaise, q.totalUsdc,
     q.ratePaisePerUsdc, JSON.stringify(taxSnapshot, (_k, v) => (typeof v === "bigint" ? v.toString() : v)),
     q.quoteHash, q.expiresAt],
  );
  return rows[0]!.id;
}

/**
 * Create an order from a quote. Idempotent on (user, idempotencyKey): a retry returns the
 * same order. A quote can back only one order (UNIQUE quote_id) and must not be stale.
 */
export async function createOrder(
  db: Db, args: { userId: string; quoteId: string; idempotencyKey: string; now: Date },
): Promise<{ orderId: string; created: boolean }> {
  return withTx(db, async (tx) => {
    const existing = await tx.query<{ id: string }>(
      "SELECT id FROM orders WHERE user_id = $1 AND idempotency_key = $2", [args.userId, args.idempotencyKey]);
    if (existing.rows[0]) return { orderId: existing.rows[0].id, created: false };

    const quote = await tx.query<{ expires_at: Date }>(
      "SELECT expires_at FROM quotes WHERE id = $1 AND user_id = $2", [args.quoteId, args.userId]);
    if (!quote.rows[0]) throw new OrderNotFoundError("quote not found");
    if (isQuoteExpired(quote.rows[0].expires_at, args.now)) throw new QuoteExpiredError("quote expired");

    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO orders (user_id, quote_id, idempotency_key) VALUES ($1,$2,$3) RETURNING id`,
      [args.userId, args.quoteId, args.idempotencyKey]);
    const orderId = rows[0]!.id;
    await tx.query(
      "INSERT INTO order_events (order_id, from_status, to_status, actor) VALUES ($1, NULL, 'QUOTED', 'system')",
      [orderId]);
    return { orderId, created: true };
  });
}

interface LockedOrder extends OrderAmounts {
  status: OrderStatus;
  userId: string;
  expiresAt: Date;
}

async function lockOrder(tx: Tx, orderId: string): Promise<LockedOrder> {
  const { rows } = await tx.query(
    `SELECT o.status, o.user_id, q.item_inr, q.fee_inr, q.gst_inr, q.tds_inr, q.gross_inr, q.total_usdc,
            q.expires_at
       FROM orders o JOIN quotes q ON q.id = o.quote_id
      WHERE o.id = $1 FOR UPDATE OF o`, [orderId]);
  const r = rows[0];
  if (!r) throw new OrderNotFoundError(orderId);
  return {
    status: r.status, userId: r.user_id, expiresAt: r.expires_at,
    itemPaise: BigInt(r.item_inr), feePaise: BigInt(r.fee_inr), gstPaise: BigInt(r.gst_inr),
    tdsPaise: BigInt(r.tds_inr), grossPaise: BigInt(r.gross_inr), totalUsdc: BigInt(r.total_usdc),
  };
}

/**
 * The single write path for order status. In one transaction: lock the row, check the
 * state machine, update status, append an order_event, write balanced ledger entries,
 * and on settlement record the TDS line for the user's annual statement.
 */
export async function transitionOrder(
  db: Db,
  args: {
    orderId: string; to: OrderStatus; actor: string; now: Date; detail?: Record<string, unknown>;
    /** When the event actually happened (e.g. the funding tx's block time); defaults to `now`. */
    occurredAt?: Date;
  },
): Promise<void> {
  await withTx(db, async (tx) => {
    const o = await lockOrder(tx, args.orderId);
    assertTransition(o.status, args.to);
    // Never fund at a stale price: approval after quote expiry is refused (constraint §3).
    if (args.to === "FUNDED" && isQuoteExpired(o.expiresAt, args.occurredAt ?? args.now)) {
      throw new QuoteExpiredError("cannot fund an order whose quote has expired");
    }

    await tx.query("UPDATE orders SET status = $2, version = version + 1, updated_at = $3 WHERE id = $1",
      [args.orderId, args.to, args.now]);
    await tx.query(
      "INSERT INTO order_events (order_id, from_status, to_status, actor, detail) VALUES ($1,$2,$3,$4,$5)",
      [args.orderId, o.status, args.to, args.actor, JSON.stringify(args.detail ?? {})]);

    const postings = postingsFor(args.to, o);
    if (postings.length) {
      assertBalanced(postings);
      const txnId = randomUUID();
      for (const p of postings) {
        await tx.query(
          `INSERT INTO ledger_entries (txn_id, account_id, order_id, user_id, currency, debit, credit, memo)
           SELECT $1, id, $2, $3, $4, $5, $6, $7 FROM ledger_accounts WHERE code = $8 AND currency = $4`,
          [txnId, args.orderId, o.userId, p.currency, p.debit, p.credit, p.memo, p.account]);
      }
    }

    if (args.to === "SETTLED") {
      const { financialYear, quarter } = financialPeriod(args.now);
      await tx.query(
        `INSERT INTO tds_records (order_id, user_id, financial_year, quarter, consideration_inr, tds_inr, rate_bps, pan_present)
         SELECT $1, $2, $3, $4, q.gross_inr, q.tds_inr, q.tds_rate_bps, u.pan_present
           FROM orders o JOIN quotes q ON q.id = o.quote_id JOIN users u ON u.id = o.user_id
          WHERE o.id = $1`,
        [args.orderId, o.userId, financialYear, quarter]);
    }
  });
}
