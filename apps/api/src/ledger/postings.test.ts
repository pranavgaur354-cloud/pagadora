import { describe, expect, it } from "vitest";
import { ORDER_STATUSES } from "../domain/order-state-machine.js";
import { assertBalanced, postingsFor, type OrderAmounts } from "./postings.js";

const amounts: OrderAmounts = {
  itemPaise: 50_000n, feePaise: 750n, gstPaise: 135n, tdsPaise: 514n, grossPaise: 51_399n, totalUsdc: 5_807_797n,
};

describe("postingsFor", () => {
  it("every status produces balanced postings", () => {
    for (const s of ORDER_STATUSES) expect(() => assertBalanced(postingsFor(s, amounts))).not.toThrow();
  });

  it("settlement puts TDS on its own ledger line", () => {
    const tds = postingsFor("SETTLED", amounts).filter((p) => p.account === "tds_payable");
    expect(tds).toEqual([expect.objectContaining({ currency: "INR", credit: 514n, debit: 0n })]);
  });

  it("omits zero lines (e.g. TDS below threshold)", () => {
    const p = postingsFor("SETTLED", { ...amounts, tdsPaise: 0n, grossPaise: 50_885n });
    expect(p.some((x) => x.account === "tds_payable")).toBe(false);
    assertBalanced(p);
  });

  it("only money-moving statuses post", () => {
    const posting = ORDER_STATUSES.filter((s) => postingsFor(s, amounts).length > 0);
    expect(posting.sort()).toEqual(["FULFILLED", "FUNDED", "REFUNDED", "SETTLED"]);
  });

  it("funded then refunded nets escrow and user_payable to zero", () => {
    const all = [...postingsFor("FUNDED", amounts), ...postingsFor("REFUNDED", amounts)];
    for (const acct of ["escrow", "user_payable"] as const) {
      const net = all.filter((p) => p.account === acct).reduce((s, p) => s + p.debit - p.credit, 0n);
      expect(net).toBe(0n);
    }
  });
});

describe("assertBalanced", () => {
  it("rejects unbalanced or malformed postings", () => {
    expect(() => assertBalanced([{ account: "escrow", currency: "USDC", debit: 1n, credit: 0n, memo: "" }])).toThrow(/unbalanced/);
    expect(() => assertBalanced([{ account: "escrow", currency: "USDC", debit: 1n, credit: 1n, memo: "" }])).toThrow(/exactly one/);
  });
});
