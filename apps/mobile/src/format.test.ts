import { describe, expect, it } from "vitest";
import { brandStyle, claudeCodeCommand, countdown, merchantName, walletLabel, inr, shortAddr, solanaPayLink, usdc } from "./format";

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

describe("brandStyle", () => {
  it("matches a merchant by sku or display name", () => {
    expect(brandStyle("amazon-pay")).toEqual({ tone: "mustard", art: "/app/art/shopping.webp", initial: "A" });
    expect(brandStyle("Amazon Pay")).toEqual(brandStyle("amazon-pay"));
    expect(brandStyle("Swiggy").tone).toBe("coral");
    expect(brandStyle("BookMyShow").art).toBeNull();
  });
  it("falls back to a neutral card for unknown merchants", () => {
    expect(brandStyle("Some New Shop")).toEqual({ tone: "cream", art: null, initial: "S" });
    expect(brandStyle("").initial).toBe("?");
  });
});

describe("merchantName", () => {
  it("names known skus and title-cases the rest", () => {
    expect(merchantName("amazon-pay")).toBe("Amazon Pay");
    expect(merchantName("swiggy")).toBe("Swiggy");
    expect(merchantName("big-basket")).toBe("Big Basket");
  });
});

describe("walletLabel", () => {
  it("calls Mobile Wallet Adapter 'your wallet app' and keeps real wallet names", () => {
    expect(walletLabel("Mobile Wallet Adapter")).toBe("your wallet app");
    expect(walletLabel("Phantom")).toBe("Phantom");
  });
});

describe("claudeCodeCommand", () => {
  it("adds the server over HTTP under its name", () => {
    expect(claudeCodeCommand("pagadora", "https://x.example/mcp")).toBe("claude mcp add --transport http pagadora https://x.example/mcp");
  });
});

describe("streaming brands", () => {
  it("gives Netflix, Google Play and Spotify a colour and the streaming art", () => {
    expect(brandStyle("Netflix")).toMatchObject({ tone: "lavender", art: "/app/art/streaming.webp", initial: "N" });
    expect(brandStyle("google-play")).toMatchObject({ tone: "sky", art: "/app/art/streaming.webp" });
    expect(brandStyle("Spotify").tone).toBe("mint");
    expect(merchantName("google-play")).toBe("Google Play");
  });
});
