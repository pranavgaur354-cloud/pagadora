import { describe, expect, it } from "vitest";
import { bpsOf, ceilDiv, inrToPaise } from "./money.js";

describe("money", () => {
  it("ceilDiv rounds up and validates", () => {
    expect(ceilDiv(10n, 3n)).toBe(4n);
    expect(ceilDiv(9n, 3n)).toBe(3n);
    expect(ceilDiv(0n, 3n)).toBe(0n);
    expect(() => ceilDiv(1n, 0n)).toThrow(RangeError);
    expect(() => ceilDiv(-1n, 2n)).toThrow(RangeError);
  });
  it("bpsOf rounds up and rejects fractional bps", () => {
    expect(bpsOf(50_000n, 150)).toBe(750n);
    expect(bpsOf(1n, 1)).toBe(1n);
    expect(() => bpsOf(1n, 1.5)).toThrow(RangeError);
  });
  it("inrToPaise parses decimals strictly", () => {
    expect(inrToPaise("88.5")).toBe(8_850n);
    expect(inrToPaise("500")).toBe(50_000n);
    expect(() => inrToPaise("1.234")).toThrow(RangeError);
    expect(() => inrToPaise("-1")).toThrow(RangeError);
  });
});
