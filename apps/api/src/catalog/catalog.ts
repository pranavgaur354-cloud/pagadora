import { DomainError } from "../errors.js";

export const CATEGORIES = ["shopping", "food", "entertainment", "travel", "streaming"] as const;
export type Category = (typeof CATEGORIES)[number];

export interface CatalogItem {
  sku: string;
  brand: string;
  category: Category;
  kind: "voucher";
  /** Allowed face values in paise. */
  denominationsPaise: bigint[];
  inStock: boolean;
  description: string;
  /** Which supplier sells it, set by CompositeVoucherProvider. Fulfilment orders from this supplier. */
  provider?: string;
}

/** Fulfilment partner's catalogue (spec §5.7). Xoxoday adapter lands in M5. */
export interface VoucherProvider {
  readonly name: string;
  listCatalog(): Promise<CatalogItem[]>;
}

const d = (...inr: number[]) => inr.map((x) => BigInt(x) * 100n);

/** Deterministic stand-in catalogue for dev and tests. Not for production. */
export class FakeVoucherProvider implements VoucherProvider {
  readonly name = "fake";
  constructor(private readonly items: CatalogItem[] = FAKE_CATALOG) {}
  async listCatalog() {
    return this.items;
  }
}

export const FAKE_CATALOG: CatalogItem[] = [
  { sku: "amazon-pay", brand: "Amazon Pay", category: "shopping", kind: "voucher", denominationsPaise: d(100, 250, 500, 1000, 2000, 5000), inStock: true, description: "Amazon Pay gift card, usable on amazon.in" },
  { sku: "flipkart", brand: "Flipkart", category: "shopping", kind: "voucher", denominationsPaise: d(250, 500, 1000, 2000), inStock: true, description: "Flipkart e-gift voucher" },
  { sku: "swiggy", brand: "Swiggy", category: "food", kind: "voucher", denominationsPaise: d(100, 250, 500, 1000), inStock: true, description: "Swiggy money voucher for food and Instamart" },
  { sku: "zomato", brand: "Zomato", category: "food", kind: "voucher", denominationsPaise: d(250, 500, 1000), inStock: false, description: "Zomato gift card" },
  { sku: "bookmyshow", brand: "BookMyShow", category: "entertainment", kind: "voucher", denominationsPaise: d(250, 500, 1000, 2000), inStock: true, description: "BookMyShow movie and events voucher" },
  { sku: "makemytrip", brand: "MakeMyTrip", category: "travel", kind: "voucher", denominationsPaise: d(1000, 2000, 5000), inStock: true, description: "MakeMyTrip holiday and flight voucher" },
];

/** Second stand-in supplier: subscription codes. Brands and amounts are placeholders until a real supplier confirms stock. */
export class FakeStreamingProvider implements VoucherProvider {
  readonly name = "fake-streaming";
  async listCatalog(): Promise<CatalogItem[]> {
    return [
      { sku: "netflix", brand: "Netflix", category: "streaming", kind: "voucher", denominationsPaise: d(500, 1000), inStock: true, description: "Netflix gift code, redeem at netflix.com/redeem" },
      { sku: "google-play", brand: "Google Play", category: "streaming", kind: "voucher", denominationsPaise: d(100, 300, 500, 1000), inStock: true, description: "Google Play code, for YouTube Premium and apps" },
      { sku: "spotify", brand: "Spotify", category: "streaming", kind: "voucher", denominationsPaise: d(500), inStock: false, description: "Spotify Premium code" },
    ];
  }
}

/**
 * Several suppliers as one catalogue, in priority order: when two sell the same sku the earlier one
 * wins. A supplier that fails is skipped so the others keep selling; if all fail, the error surfaces.
 */
export class CompositeVoucherProvider implements VoucherProvider {
  readonly name: string;
  constructor(private readonly providers: VoucherProvider[]) {
    this.name = providers.map((p) => p.name).join("+");
  }
  async listCatalog(): Promise<CatalogItem[]> {
    const results = await Promise.allSettled(this.providers.map(async (p) => (await p.listCatalog()).map((i) => ({ ...i, provider: p.name }))));
    if (results.every((r) => r.status === "rejected")) throw new Error(`every supplier failed (${this.name})`);
    const seen = new Set<string>();
    return results.flatMap((r) => (r.status === "fulfilled" ? r.value : [])).filter((i) => !seen.has(i.sku) && !!seen.add(i.sku));
  }
}

export interface CatalogQuery {
  query?: string;
  category?: Category;
  maxDenominationPaise?: bigint;
}

export class CatalogService {
  constructor(private readonly provider: VoucherProvider) {}

  async search(q: CatalogQuery): Promise<CatalogItem[]> {
    const needle = q.query?.trim().toLowerCase();
    return (await this.provider.listCatalog()).filter((i) =>
      (!needle || i.brand.toLowerCase().includes(needle) || i.sku.includes(needle) || i.description.toLowerCase().includes(needle)) &&
      (!q.category || i.category === q.category) &&
      (q.maxDenominationPaise === undefined || i.denominationsPaise.some((x) => x <= q.maxDenominationPaise!)));
  }

  /** The item and face value, or a typed error the agent can act on. */
  async resolve(sku: string, denominationPaise: bigint): Promise<CatalogItem> {
    const item = (await this.provider.listCatalog()).find((i) => i.sku === sku);
    if (!item) throw new DomainError("NOT_FOUND", `unknown sku ${sku}`);
    if (!item.inStock) throw new DomainError("OUT_OF_STOCK", `${item.brand} is out of stock`);
    if (!item.denominationsPaise.includes(denominationPaise)) {
      throw new DomainError("INVALID_INPUT", `${item.brand} is not sold in that denomination`, {
        allowed_inr: item.denominationsPaise.map((x) => Number(x / 100n)),
      });
    }
    return item;
  }
}
