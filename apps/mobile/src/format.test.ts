import { describe, expect, it } from "vitest";
import { countdown, inr, shortAddr, solanaPayLink, usdc } from "./format";

describe("format", () => {
  it("formats INR with Indian grouping", () => {
    expect(inr(102798)).toBe("₹1,02,798.00");
    expect(inr(5.14)).toBe("₹5.14");
  });
  it("trims USDC sensibly", () => {
    expect(usdc("5.807797")).toBe("5.807797");
    expect(usdc("12.500000")).toBe("12.50");
    expect(usdc("3.000000")).toBe("3.00");
  });
  it("counts down and clamps at zero", () => {
    expect(countdown(42_100)).toBe("0:43");
    expect(countdown(61_000)).toBe("1:01");
    expect(countdown(-5)).toBe("0:00");
  });
  it("builds Solana Pay links with the URL encoded", () => {
    expect(solanaPayLink("https://pay.example", "abc")).toBe("solana:https%3A%2F%2Fpay.example%2Fpay%2Fabc");
    expect(shortAddr("8hBscWXnJXYihw86CyG4UEafwmJEatVsHwaJkhNb33Sb")).toBe("8hBs…33Sb");
  });
});
