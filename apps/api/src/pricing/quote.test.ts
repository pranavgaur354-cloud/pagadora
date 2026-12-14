import { describe, expect, it } from "vitest";
import { PricingConfigSchema, TaxConfigSchema } from "../config.js";
import { checkRateSpread, computeQuote, isQuoteExpired, RateSpreadError, type QuoteInput } from "./quote.js";

const now = new Date("2026-12-14T10:00:00Z");
const base: QuoteInput = {
  userId: "u1", sku: "amazon-500", itemPaise: 50_000n, ratePaisePerUsdc: 8_850n,
  panPresent: true, priorAnnualConsiderationPaise: 0n, now,
  tax: TaxConfigSchema.parse({}), pricing: PricingConfigSchema.parse({}),
};

describe("computeQuote", () => {
  it("builds the ₹500 voucher quote line by line", () => {
    const q = computeQuote(base);
    expect(q.feePaise).toBe(750n);   // 1.5% of 50000
    expect(q.gstPaise).toBe(135n);   // 18% of 750
    expect(q.grossPaise).toBe(51_399n); // ceil(50885 / 0.99)
    expect(q.tdsPaise).toBe(514n);
    expect(q.itemPaise + q.feePaise + q.gstPaise + q.tdsPaise).toBe(q.grossPaise);
    expect(q.totalUsdc).toBe(5_807_797n); // ceil(51399 * 1e6 / 8850) = 5.807797 USDC
    expect(q.expiresAt.toISOString()).toBe("2026-12-14T10:01:00.000Z");
  });

  it("USDC total always covers gross INR at the quoted rate", () => {
    for (const rate of [8_123n, 8_850n, 9_001n]) {
      const q = computeQuote({ ...base, ratePaisePerUsdc: rate });
      expect(q.totalUsdc * rate).toBeGreaterThanOrEqual(q.grossPaise * 1_000_000n);
    }
  });

  it("adds a fixed fee and honours a configurable TTL", () => {
    const q = computeQuote({ ...base, pricing: PricingConfigSchema.parse({ feeBps: 0, feeFixedPaise: "1000", quoteTtlSeconds: 30 }) });
    expect(q.feePaise).toBe(1_000n);
    expect(q.gstPaise).toBe(180n);
    expect(q.expiresAt.getTime() - now.getTime()).toBe(30_000);
  });

  it("hash changes when any money field changes and is stable otherwise", () => {
    const a = computeQuote(base), b = computeQuote(base);
    expect(a.quoteHash.equals(b.quoteHash)).toBe(true);
    expect(a.quoteHash.equals(computeQuote({ ...base, ratePaisePerUsdc: 8_851n }).quoteHash)).toBe(false);
    expect(a.quoteHash.equals(computeQuote({ ...base, userId: "u2" }).quoteHash)).toBe(false);
  });

  it("rejects bad inputs", () => {
    expect(() => computeQuote({ ...base, itemPaise: 0n })).toThrow(RangeError);
    expect(() => computeQuote({ ...base, ratePaisePerUsdc: 0n })).toThrow(RangeError);
  });

  it("expires exactly at expiresAt", () => {
    const q = computeQuote(base);
    expect(isQuoteExpired(q.expiresAt, new Date(q.expiresAt.getTime() - 1))).toBe(false);
    expect(isQuoteExpired(q.expiresAt, q.expiresAt)).toBe(true);
  });
});

describe("checkRateSpread", () => {
  it("passes within spread and rejects outside it", () => {
    expect(() => checkRateSpread(8_850n, 8_900n, 100)).not.toThrow();  // 0.56%
    expect(() => checkRateSpread(8_850n, 8_950n, 100)).toThrow(RateSpreadError); // 1.13%
    expect(() => checkRateSpread(0n, 8_850n, 100)).toThrow(RateSpreadError);
  });
});
