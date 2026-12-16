import { describe, expect, it } from "vitest";
import { CatalogService, CompositeVoucherProvider, FakeStreamingProvider, FakeVoucherProvider, type CatalogItem, type VoucherProvider } from "./catalog.js";

const item = (sku: string, brand = sku): CatalogItem =>
  ({ sku, brand, category: "shopping", kind: "voucher", denominationsPaise: [50_000n], inStock: true, description: brand });
const provider = (name: string, items: CatalogItem[]): VoucherProvider => ({ name, listCatalog: async () => items });
const broken = (name: string): VoucherProvider => ({ name, listCatalog: async () => { throw new Error("supplier down"); } });

describe("CompositeVoucherProvider", () => {
  it("merges suppliers and tags each item with the supplier that sells it", async () => {
    const all = await new CompositeVoucherProvider([new FakeVoucherProvider(), new FakeStreamingProvider()]).listCatalog();
    expect(all.find((i) => i.sku === "amazon-pay")?.provider).toBe("fake");
    expect(all.find((i) => i.sku === "netflix")?.provider).toBe("fake-streaming");
  });

  it("lets the earlier supplier win when two sell the same sku", async () => {
    const all = await new CompositeVoucherProvider([provider("a", [item("x", "From A")]), provider("b", [item("x", "From B"), item("y")])]).listCatalog();
    expect(all.map((i) => [i.sku, i.provider, i.brand])).toEqual([["x", "a", "From A"], ["y", "b", "y"]]);
  });

  it("keeps selling from the other suppliers when one is down", async () => {
    const all = await new CompositeVoucherProvider([broken("a"), provider("b", [item("y")])]).listCatalog();
    expect(all.map((i) => i.sku)).toEqual(["y"]);
  });

  it("fails when every supplier is down, rather than showing an empty shop", async () => {
    await expect(new CompositeVoucherProvider([broken("a"), broken("b")]).listCatalog()).rejects.toThrow(/supplier/);
  });
});

describe("streaming category", () => {
  it("finds Netflix and Google Play by category", async () => {
    const svc = new CatalogService(new CompositeVoucherProvider([new FakeVoucherProvider(), new FakeStreamingProvider()]));
    const skus = (await svc.search({ category: "streaming" })).map((i) => i.sku);
    expect(skus).toEqual(expect.arrayContaining(["netflix", "google-play"]));
  });
});
