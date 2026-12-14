import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";

describe("loadConfig", () => {
  const env = { DATABASE_URL: "postgres://a:b@localhost:5432/x" };

  it("applies defaults: 1% TDS, 20% without PAN, 18% GST, 60s quotes", () => {
    const c = loadConfig(env);
    expect(c.tax).toEqual({ tdsRateBps: 100, tdsNoPanRateBps: 2_000, tdsAnnualThresholdPaise: 0n, gstOnFeeBps: 1_800 });
    expect(c.pricing.quoteTtlSeconds).toBe(60);
    expect(c.env.NODE_ENV).toBe("development");
  });

  it("overrides tax and pricing from JSON env", () => {
    const c = loadConfig({ ...env, TAX_CONFIG: '{"tdsRateBps":200,"tdsAnnualThresholdPaise":"5000000"}', PRICING_CONFIG: '{"quoteTtlSeconds":45}' });
    expect(c.tax.tdsRateBps).toBe(200);
    expect(c.tax.tdsAnnualThresholdPaise).toBe(5_000_000n);
    expect(c.pricing.quoteTtlSeconds).toBe(45);
  });

  it("fails fast on bad config", () => {
    expect(() => loadConfig({})).toThrow();
    expect(() => loadConfig({ ...env, TAX_CONFIG: '{"tdsRateBps":-1}' })).toThrow();
  });
});
