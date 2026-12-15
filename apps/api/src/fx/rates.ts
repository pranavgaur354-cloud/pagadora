import { DomainError } from "../errors.js";
import { checkRateSpread, RateSpreadError } from "../pricing/quote.js";

/** USDC/INR source (spec §5.5). Primary = off-ramp partner quote API; secondary = sanity check. */
export interface RateProvider {
  readonly name: string;
  /** INR paise per 1 USDC. */
  paisePerUsdc(): Promise<bigint>;
}

/** Fixed rate from config, for dev until the off-ramp adapter lands (M5). */
export class FixedRateProvider implements RateProvider {
  constructor(readonly name: string, private readonly rate: bigint) {}
  async paisePerUsdc() {
    return this.rate;
  }
}

export async function checkedRate(primary: RateProvider, secondary: RateProvider, maxSpreadBps: number): Promise<bigint> {
  let a: bigint, b: bigint;
  try {
    [a, b] = await Promise.all([primary.paisePerUsdc(), secondary.paisePerUsdc()]);
  } catch (e) {
    throw new DomainError("RATE_UNAVAILABLE", `rate source failed: ${(e as Error).message}`);
  }
  try {
    checkRateSpread(a, b, maxSpreadBps);
  } catch (e) {
    if (e instanceof RateSpreadError) throw new DomainError("RATE_UNAVAILABLE", "rate sources disagree; try again shortly");
    throw e;
  }
  return a;
}
