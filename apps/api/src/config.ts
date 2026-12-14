import { z } from "zod";

/** Tax rules are data, not code (constraint §3). Defaults reflect s.194S as we understand it; see docs/open-questions.md. */
export const TaxConfigSchema = z.object({
  tdsRateBps: z.number().int().min(0).max(10_000).default(100),          // 1%
  tdsNoPanRateBps: z.number().int().min(0).max(10_000).default(2_000),   // 20% when PAN missing (s.206AA)
  /** Annual consideration (paise) below which no TDS is deducted. 0 = always deduct. */
  tdsAnnualThresholdPaise: z.coerce.bigint().default(0n),
  gstOnFeeBps: z.number().int().min(0).max(10_000).default(1_800),       // 18%
});
export type TaxConfig = z.infer<typeof TaxConfigSchema>;

export const PricingConfigSchema = z.object({
  feeBps: z.number().int().min(0).max(10_000).default(150),
  feeFixedPaise: z.coerce.bigint().default(0n),
  quoteTtlSeconds: z.number().int().positive().default(60),
  /** Max allowed difference between primary and secondary FX sources. */
  maxRateSpreadBps: z.number().int().positive().default(100),
});
export type PricingConfig = z.infer<typeof PricingConfigSchema>;

const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "staging", "production"]).default("development"),
  PORT: z.coerce.number().int().default(3000),
  DATABASE_URL: z.string().url(),
});

export interface AppConfig {
  env: z.infer<typeof EnvSchema>;
  tax: TaxConfig;
  pricing: PricingConfig;
}

export function loadConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
  return {
    env: EnvSchema.parse(source),
    tax: TaxConfigSchema.parse(source.TAX_CONFIG ? JSON.parse(source.TAX_CONFIG) : {}),
    pricing: PricingConfigSchema.parse(source.PRICING_CONFIG ? JSON.parse(source.PRICING_CONFIG) : {}),
  };
}
