const inrFmt = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", minimumFractionDigits: 2 });

/** ₹1,02,798.00 (Indian digit grouping). */
export const inr = (n: number) => inrFmt.format(n);

/** USDC with trailing zeros trimmed but at least 2 decimals: "5.807797", "12.50". */
export function usdc(s: string): string {
  const [w, f = ""] = s.split(".");
  const trimmed = f.replace(/0+$/, "");
  return `${w}.${trimmed.length >= 2 ? trimmed : trimmed.padEnd(2, "0")}`;
}

/** "0:42" style countdown; "0:00" once passed. */
export function countdown(msLeft: number): string {
  const s = Math.max(0, Math.ceil(msLeft / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export const SCOPE_TEXT: Record<string, string> = {
  "catalog:read": "Search vouchers and see prices",
  "orders:create": "Request purchases for you to approve",
  "subscriptions:manage": "Manage autopay plans within your on-chain limit",
};

export const shortAddr = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;

/** Solana Pay transaction request link (https://docs.solanapay.com/spec#specification-transaction-request). */
export const solanaPayLink = (origin: string, approvalId: string) => `solana:${encodeURIComponent(`${origin}/pay/${approvalId}`)}`;

export type Tone = "mustard" | "coral" | "mint" | "sky" | "lavender" | "cream";
export interface BrandStyle { tone: Tone; art: string | null; initial: string }

const ART = { shopping: "/app/art/shopping.webp", food: "/app/art/food.webp", streaming: "/app/art/streaming.webp" } as const;
const BRANDS: Record<string, { tone: Tone; art: string | null }> = {
  amazonpay: { tone: "mustard", art: ART.shopping },
  flipkart: { tone: "mustard", art: ART.shopping },
  swiggy: { tone: "coral", art: ART.food },
  zomato: { tone: "coral", art: ART.food },
  netflix: { tone: "lavender", art: ART.streaming },
  googleplay: { tone: "sky", art: ART.streaming },
  spotify: { tone: "mint", art: ART.streaming },
  bookmyshow: { tone: "mint", art: null },
  makemytrip: { tone: "sky", art: null },
};

/** Card colour and illustration for a merchant, by sku ("amazon-pay") or name ("Amazon Pay"). Lavender is kept for agent requests. */
export function brandStyle(merchant: string): BrandStyle {
  const known = BRANDS[merchant.toLowerCase().replace(/[^a-z]/g, "")];
  return { tone: known?.tone ?? "cream", art: known?.art ?? null, initial: merchant.trim().charAt(0).toUpperCase() || "?" };
}

const NAMES: Record<string, string> = { "amazon-pay": "Amazon Pay", "google-play": "Google Play", bookmyshow: "BookMyShow", makemytrip: "MakeMyTrip" };
/** "amazon-pay" → "Amazon Pay"; unknown skus are title-cased. */
export const merchantName = (sku: string) => NAMES[sku] ?? sku.split(/[-_]/).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");

/** What the user sees for a wallet. Solana's Mobile Wallet Adapter opens whichever wallet app is installed. */
export const walletLabel = (name: string) => (name === "Mobile Wallet Adapter" ? "your wallet app" : name);

/** The one-line Claude Code setup (docs: code.claude.com/docs/en/mcp). */
export const claudeCodeCommand = (name: string, url: string) => `claude mcp add --transport http ${name} ${url}`;
