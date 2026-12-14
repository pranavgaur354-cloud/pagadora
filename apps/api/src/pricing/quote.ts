import { createHash } from "node:crypto";
import type { PricingConfig, TaxConfig } from "../config.js";
import { bpsOf, ceilDiv, USDC_MICRO, type MicroUsdc, type Paise } from "../money.js";
import { computeTds } from "../tax/tds.js";

export class RateSpreadError extends Error {
  readonly code = "RATE_UNAVAILABLE";
}

/** Reject if the two FX sources differ by more than maxBps of the primary. */
export function checkRateSpread(primary: bigint, secondary: bigint, maxBps: number): void {
  if (primary <= 0n || secondary <= 0n) throw new RateSpreadError("non-positive rate");
  const diff = primary > secondary ? primary - secondary : secondary - primary;
  if (diff * 10_000n > primary * BigInt(maxBps)) {
    throw new RateSpreadError(`rate sources disagree: ${primary} vs ${secondary}`);
  }
}

export interface QuoteInput {
  userId: string;
  sku: string;
  itemPaise: Paise;
  /** INR paise per 1 USDC from the off-ramp partner, e.g. 8850n for ₹88.50. */
  ratePaisePerUsdc: bigint;
  panPresent: boolean;
  priorAnnualConsiderationPaise: Paise;
  now: Date;
  tax: TaxConfig;
  pricing: PricingConfig;
}

export interface QuoteBreakdown {
  userId: string;
  sku: string;
  itemPaise: Paise;
  feePaise: Paise;
  gstPaise: Paise;
  tdsPaise: Paise;
  tdsRateBps: number;
  grossPaise: Paise;
  totalUsdc: MicroUsdc;
  ratePaisePerUsdc: bigint;
  expiresAt: Date;
  quoteHash: Buffer;
}

export function computeQuote(q: QuoteInput): QuoteBreakdown {
  if (q.itemPaise <= 0n) throw new RangeError("item price must be positive");
  if (q.ratePaisePerUsdc <= 0n) throw new RangeError("rate must be positive");

  const feePaise = bpsOf(q.itemPaise, q.pricing.feeBps) + q.pricing.feeFixedPaise;
  const gstPaise = bpsOf(feePaise, q.tax.gstOnFeeBps);
  const netPaise = q.itemPaise + feePaise + gstPaise;
  const tds = computeTds({
    netPaise, panPresent: q.panPresent,
    priorAnnualConsiderationPaise: q.priorAnnualConsiderationPaise, tax: q.tax,
  });
  const totalUsdc = ceilDiv(tds.grossPaise * USDC_MICRO, q.ratePaisePerUsdc);
  const expiresAt = new Date(q.now.getTime() + q.pricing.quoteTtlSeconds * 1000);

  const body = {
    userId: q.userId, sku: q.sku, itemPaise: q.itemPaise, feePaise, gstPaise,
    tdsPaise: tds.tdsPaise, tdsRateBps: tds.rateBps, grossPaise: tds.grossPaise,
    totalUsdc, ratePaisePerUsdc: q.ratePaisePerUsdc, expiresAt,
  };
  return { ...body, quoteHash: hashQuote(body) };
}

/** Stable hash over every field that affects money. The escrow program checks amount against this. */
export function hashQuote(body: Omit<QuoteBreakdown, "quoteHash">): Buffer {
  const ordered = Object.keys(body).sort().map((k) => {
    const v = (body as Record<string, unknown>)[k];
    return [k, typeof v === "bigint" ? v.toString() : v instanceof Date ? v.toISOString() : v];
  });
  return createHash("sha256").update(JSON.stringify(ordered)).digest();
}

export function isQuoteExpired(expiresAt: Date, now: Date): boolean {
  return now.getTime() >= expiresAt.getTime();
}
