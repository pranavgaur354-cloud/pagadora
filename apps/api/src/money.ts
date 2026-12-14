/** Money is bigint minor units everywhere: INR in paise, USDC in micro-USDC (6 dp). */
export type Paise = bigint;
export type MicroUsdc = bigint;

export const USDC_MICRO = 1_000_000n;

/** Ceiling division for non-negative bigints. Rounding up always favours the platform side of a quote. */
export function ceilDiv(a: bigint, b: bigint): bigint {
  if (b <= 0n) throw new RangeError("divisor must be positive");
  if (a < 0n) throw new RangeError("dividend must be non-negative");
  return (a + b - 1n) / b;
}

/** Basis points of an amount, rounded up. 100 bps = 1%. */
export function bpsOf(amount: bigint, bps: number): bigint {
  if (!Number.isInteger(bps) || bps < 0) throw new RangeError("bps must be a non-negative integer");
  return ceilDiv(amount * BigInt(bps), 10_000n);
}

/** Parse a decimal string like "88.50" into paise. Rejects floats with more than 2 dp. */
export function inrToPaise(s: string): Paise {
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) throw new RangeError(`invalid INR amount: ${s}`);
  return BigInt(m[1]!) * 100n + BigInt((m[2] ?? "").padEnd(2, "0"));
}
