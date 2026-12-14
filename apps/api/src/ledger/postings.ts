import type { OrderStatus } from "../domain/order-state-machine.js";

export type Currency = "INR" | "USDC";
export type AccountCode =
  | "escrow" | "user_payable" | "vault" | "fx_clearing" | "inr_float"
  | "voucher_cost" | "voucher_sales" | "fee_revenue" | "gst_payable" | "tds_payable" | "partner_payable";

export interface Posting {
  account: AccountCode;
  currency: Currency;
  debit: bigint;
  credit: bigint;
  memo: string;
}

export interface OrderAmounts {
  itemPaise: bigint;
  feePaise: bigint;
  gstPaise: bigint;
  tdsPaise: bigint;
  grossPaise: bigint;
  totalUsdc: bigint;
}

const dr = (account: AccountCode, currency: Currency, amount: bigint, memo: string): Posting =>
  ({ account, currency, debit: amount, credit: 0n, memo });
const cr = (account: AccountCode, currency: Currency, amount: bigint, memo: string): Posting =>
  ({ account, currency, debit: 0n, credit: amount, memo });

/**
 * Ledger postings for entering `to`. Statuses with no money movement return [].
 *
 *  FUNDED    USDC lands in on-chain escrow; we owe it back to the user until settle.
 *  FULFILLED We bought the voucher from the provider out of INR float.
 *  SETTLED   Escrow released to vault; the user's USDC is exchanged (via fx_clearing) for
 *            voucher sales + fee + GST payable + TDS payable, which sum to gross INR.
 *  REFUNDED  Escrow returned to the user.
 */
export function postingsFor(to: OrderStatus, a: OrderAmounts): Posting[] {
  switch (to) {
    case "FUNDED":
      return [
        dr("escrow", "USDC", a.totalUsdc, "USDC received into escrow"),
        cr("user_payable", "USDC", a.totalUsdc, "held for user pending fulfilment"),
      ];
    case "FULFILLED":
      return [
        dr("voucher_cost", "INR", a.itemPaise, "voucher purchased from provider"),
        cr("inr_float", "INR", a.itemPaise, "paid from INR float"),
      ];
    case "SETTLED":
      return [
        dr("vault", "USDC", a.totalUsdc, "escrow released to treasury vault"),
        cr("escrow", "USDC", a.totalUsdc, "escrow released to treasury vault"),
        dr("user_payable", "USDC", a.totalUsdc, "user obligation discharged"),
        cr("fx_clearing", "USDC", a.totalUsdc, "USDC consideration received"),
        dr("fx_clearing", "INR", a.grossPaise, "INR value of USDC consideration"),
        cr("voucher_sales", "INR", a.itemPaise, "voucher sale"),
        ...(a.feePaise > 0n ? [cr("fee_revenue", "INR", a.feePaise, "platform fee")] : []),
        ...(a.gstPaise > 0n ? [cr("gst_payable", "INR", a.gstPaise, "GST on platform fee")] : []),
        ...(a.tdsPaise > 0n ? [cr("tds_payable", "INR", a.tdsPaise, "TDS u/s 194S")] : []),
      ];
    case "REFUNDED":
      return [
        dr("user_payable", "USDC", a.totalUsdc, "refund to user"),
        cr("escrow", "USDC", a.totalUsdc, "escrow returned to user"),
      ];
    default:
      return [];
  }
}

/** Sum check per currency; the DB trigger enforces the same at commit. */
export function assertBalanced(postings: Posting[]): void {
  const sums = new Map<Currency, bigint>();
  for (const p of postings) {
    if (p.debit < 0n || p.credit < 0n || (p.debit === 0n) === (p.credit === 0n)) {
      throw new Error(`invalid posting on ${p.account}: exactly one side must be positive`);
    }
    sums.set(p.currency, (sums.get(p.currency) ?? 0n) + p.debit - p.credit);
  }
  for (const [ccy, net] of sums) if (net !== 0n) throw new Error(`unbalanced ${ccy}: net ${net}`);
}
