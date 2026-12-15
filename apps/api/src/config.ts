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

export const LimitsConfigSchema = z.object({
  perOrderPaise: z.coerce.bigint().default(1_000_000n),     // ₹10,000
  dailyPaise: z.coerce.bigint().default(2_500_000n),        // ₹25,000
  monthlyPaise: z.coerce.bigint().default(10_000_000n),     // ₹1,00,000
  firstOrderPerOrderPaise: z.coerce.bigint().default(200_000n), // ₹2,000 until the first settled order
  firstOrderDailyPaise: z.coerce.bigint().default(200_000n),
  firstOrderMonthlyPaise: z.coerce.bigint().default(200_000n),
});
export type LimitsEnvConfig = z.infer<typeof LimitsConfigSchema>;

const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "staging", "production"]).default("development"),
  PORT: z.coerce.number().int().default(3000),
  DATABASE_URL: z.string().url(),
  /** Public origin users, wallets and agents reach us at, e.g. https://pay.example.com */
  PUBLIC_BASE_URL: z.string().url().default("http://localhost:3000"),
  SESSION_SECRET: z.string().min(32).optional(),
  SOLANA_RPC: z.string().url().default("https://api.devnet.solana.com"),
  SOLANA_CLUSTER: z.enum(["devnet", "mainnet-beta", "localnet"]).default("devnet"),
  USDC_MINT: z.string().optional(),
  /** Dev only: keypair files. Production uses KMS signers. */
  PAYER_KEYPAIR_PATH: z.string().optional(),
  QUOTE_SIGNER_KEYPAIR_PATH: z.string().optional(),
  /** Fixed USDC/INR rate until the off-ramp adapter (M5), as "88.50". */
  DEV_FIXED_RATE_INR: z.string().default("88.50"),
  VAPID_PUBLIC_KEY: z.string().optional(),
  VAPID_PRIVATE_KEY: z.string().optional(),
  VAPID_SUBJECT: z.string().default("mailto:ops@example.invalid"),
  MOBILE_DIST: z.string().optional(),
});

export interface AppConfig {
  env: z.infer<typeof EnvSchema>;
  tax: TaxConfig;
  pricing: PricingConfig;
  limits: LimitsEnvConfig;
}

export function loadConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
  return {
    env: EnvSchema.parse(source),
    tax: TaxConfigSchema.parse(source.TAX_CONFIG ? JSON.parse(source.TAX_CONFIG) : {}),
    pricing: PricingConfigSchema.parse(source.PRICING_CONFIG ? JSON.parse(source.PRICING_CONFIG) : {}),
    limits: LimitsConfigSchema.parse(source.LIMITS_CONFIG ? JSON.parse(source.LIMITS_CONFIG) : {}),
  };
}
