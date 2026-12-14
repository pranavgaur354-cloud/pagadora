import type { TaxConfig } from "../config.js";
import { ceilDiv, type Paise } from "../money.js";

export interface TdsInput {
  /** What the user receives in INR: item + fee + GST on fee. */
  netPaise: Paise;
  panPresent: boolean;
  /** Consideration already recorded for this user in the current financial year. */
  priorAnnualConsiderationPaise: Paise;
  tax: TaxConfig;
}

export interface TdsResult {
  /** Gross consideration for the USDC (net + TDS). The user pays this, converted to USDC. */
  grossPaise: Paise;
  tdsPaise: Paise;
  rateBps: number;
}

/**
 * Gross-up (decision 2026-12-14, docs/decisions.md): the user receives the full net value,
 * and pays extra USDC so that TDS = rate x gross. gross = ceil(net / (1 - rate)).
 */
export function computeTds(input: TdsInput): TdsResult {
  const { netPaise, panPresent, priorAnnualConsiderationPaise, tax } = input;
  if (netPaise <= 0n) throw new RangeError("net amount must be positive");
  const rateBps = panPresent ? tax.tdsRateBps : tax.tdsNoPanRateBps;
  if (rateBps >= 10_000) throw new RangeError("TDS rate must be below 100%");

  const grossIfDeducted = ceilDiv(netPaise * 10_000n, BigInt(10_000 - rateBps));
  if (!tdsApplies(priorAnnualConsiderationPaise, grossIfDeducted, tax.tdsAnnualThresholdPaise)) {
    return { grossPaise: netPaise, tdsPaise: 0n, rateBps: 0 };
  }
  return { grossPaise: grossIfDeducted, tdsPaise: grossIfDeducted - netPaise, rateBps };
}

/**
 * Deduct on the whole of the order that takes the year's total past the threshold, and on
 * every order after it. Threshold 0 means always deduct. Pending CA confirmation (open-questions Q1).
 */
export function tdsApplies(prior: Paise, thisOrder: Paise, threshold: Paise): boolean {
  return prior + thisOrder > threshold;
}

/** Indian financial year (Apr-Mar) and quarter, in IST, for TDS returns. */
export function financialPeriod(at: Date): { financialYear: string; quarter: 1 | 2 | 3 | 4 } {
  const ist = new Date(at.getTime() + 330 * 60_000);
  const y = ist.getUTCFullYear();
  const m = ist.getUTCMonth(); // 0 = Jan
  const startYear = m >= 3 ? y : y - 1;
  const quarter = (m >= 3 ? Math.floor((m - 3) / 3) + 1 : 4) as 1 | 2 | 3 | 4;
  return { financialYear: `${startYear}-${String((startYear + 1) % 100).padStart(2, "0")}`, quarter };
}
