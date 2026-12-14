import { describe, expect, it } from "vitest";
import { TaxConfigSchema } from "../config.js";
import { computeTds, financialPeriod, tdsApplies } from "./tds.js";

const tax = TaxConfigSchema.parse({});

describe("computeTds (gross-up)", () => {
  it("grosses up so the user keeps the full net value", () => {
    // net ₹508.85 at 1%: gross = ceil(50885 / 0.99) = 51399 paise
    const r = computeTds({ netPaise: 50_885n, panPresent: true, priorAnnualConsiderationPaise: 0n, tax });
    expect(r).toEqual({ grossPaise: 51_399n, tdsPaise: 514n, rateBps: 100 });
    expect(r.grossPaise - r.tdsPaise).toBe(50_885n);
  });

  it("TDS is never less than rate x gross (rounding favours the tax authority)", () => {
    for (const net of [1n, 99n, 100n, 12_345n, 99_999_999n]) {
      const r = computeTds({ netPaise: net, panPresent: true, priorAnnualConsiderationPaise: 0n, tax });
      expect(r.tdsPaise * 10_000n).toBeGreaterThanOrEqual(r.grossPaise * 100n); // tds >= 1% of gross
      expect(r.tdsPaise * 10_000n - r.grossPaise * 100n).toBeLessThan(10_000n);  // and < 1 paise over
    }
  });

  it("uses the no-PAN rate when PAN is missing", () => {
    const r = computeTds({ netPaise: 80_000n, panPresent: false, priorAnnualConsiderationPaise: 0n, tax });
    expect(r).toEqual({ grossPaise: 100_000n, tdsPaise: 20_000n, rateBps: 2_000 });
  });

  it("skips TDS while the year's total stays at or under the threshold", () => {
    const t = TaxConfigSchema.parse({ tdsAnnualThresholdPaise: "5000000" }); // ₹50,000
    const r = computeTds({ netPaise: 10_000n, panPresent: true, priorAnnualConsiderationPaise: 0n, tax: t });
    expect(r).toEqual({ grossPaise: 10_000n, tdsPaise: 0n, rateBps: 0 });
  });

  it("deducts on the whole order that crosses the threshold", () => {
    const t = TaxConfigSchema.parse({ tdsAnnualThresholdPaise: "5000000" });
    const r = computeTds({ netPaise: 99_000n, panPresent: true, priorAnnualConsiderationPaise: 4_950_000n, tax: t });
    expect(r).toEqual({ grossPaise: 100_000n, tdsPaise: 1_000n, rateBps: 100 });
  });

  it("reads the rate from config, not code", () => {
    const t = TaxConfigSchema.parse({ tdsRateBps: 200 });
    expect(computeTds({ netPaise: 98_000n, panPresent: true, priorAnnualConsiderationPaise: 0n, tax: t }).tdsPaise).toBe(2_000n);
  });

  it("rejects non-positive amounts and a 100% rate", () => {
    expect(() => computeTds({ netPaise: 0n, panPresent: true, priorAnnualConsiderationPaise: 0n, tax })).toThrow(RangeError);
    const t = TaxConfigSchema.parse({ tdsNoPanRateBps: 10_000 });
    expect(() => computeTds({ netPaise: 1n, panPresent: false, priorAnnualConsiderationPaise: 0n, tax: t })).toThrow(RangeError);
  });

  it("tdsApplies treats threshold 0 as always", () => {
    expect(tdsApplies(0n, 1n, 0n)).toBe(true);
    expect(tdsApplies(0n, 100n, 100n)).toBe(false);
  });
});

describe("financialPeriod", () => {
  it.each([
    ["2026-04-01T00:00:00+05:30", "2026-27", 1],
    ["2026-03-31T23:59:59+05:30", "2025-26", 4],
    ["2026-07-15T12:00:00Z", "2026-27", 2],
    ["2026-12-14T12:00:00Z", "2026-27", 3],
    ["2027-01-01T00:00:00+05:30", "2026-27", 4],
    ["2026-03-31T19:00:00Z", "2026-27", 1], // already 1 Apr in IST
  ])("%s -> FY %s Q%i", (iso, fy, q) => {
    expect(financialPeriod(new Date(iso))).toEqual({ financialYear: fy, quarter: q });
  });
});
