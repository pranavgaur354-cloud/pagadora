import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { Db } from "../src/db/pool.js";
import { PricingConfigSchema, TaxConfigSchema } from "../src/config.js";
import { computeQuote } from "../src/pricing/quote.js";
import { createOrder, saveQuote, transitionOrder, QuoteExpiredError } from "../src/orders/order-service.js";
import { IllegalTransitionError, type OrderStatus } from "../src/domain/order-state-machine.js";
import { freshDb, makeUser } from "./helpers.js";

const tax = TaxConfigSchema.parse({});
const pricing = PricingConfigSchema.parse({});
const t0 = new Date("2026-12-14T10:00:00Z");
const later = (s: number) => new Date(t0.getTime() + s * 1000);

let db: Db;
beforeAll(async () => { db = await freshDb(); });
afterAll(async () => { await db.end(); });

async function newOrder(userId: string, key: string = randomUUID()) {
  const q = computeQuote({ userId, sku: "amazon-500", itemPaise: 50_000n, ratePaisePerUsdc: 8_850n,
    panPresent: true, priorAnnualConsiderationPaise: 0n, now: t0, tax, pricing });
  const quoteId = await saveQuote(db, q, tax);
  const { orderId } = await createOrder(db, { userId, quoteId, idempotencyKey: key, now: later(1) });
  return { orderId, quoteId, q };
}

async function walk(orderId: string, path: OrderStatus[]) {
  let s = 2;
  for (const to of path) await transitionOrder(db, { orderId, to, actor: "test", now: later(s++) });
}

async function trialBalance(orderId: string) {
  const { rows } = await db.query<{ code: string; currency: string; net: string }>(
    `SELECT a.code, e.currency, sum(e.debit - e.credit)::text AS net
       FROM ledger_entries e JOIN ledger_accounts a ON a.id = e.account_id
      WHERE e.order_id = $1 GROUP BY a.code, e.currency`, [orderId]);
  return Object.fromEntries(rows.map((r) => [`${r.code}:${r.currency}`, BigInt(r.net)]));
}

async function assertLedgerBalanced() {
  const { rows } = await db.query(
    `SELECT txn_id, currency FROM ledger_entries GROUP BY txn_id, currency HAVING sum(debit) <> sum(credit)`);
  expect(rows).toEqual([]);
}

describe("M1 acceptance: order lifecycle with balanced ledger", () => {
  it("happy path QUOTED -> ... -> SETTLED", async () => {
    const user = await makeUser(db);
    const { orderId, q } = await newOrder(user);
    await walk(orderId, ["PENDING_APPROVAL", "FUNDED", "FULFILLING", "FULFILLED", "SETTLED"]);

    const events = await db.query("SELECT to_status FROM order_events WHERE order_id = $1 ORDER BY id", [orderId]);
    expect(events.rows.map((r) => r.to_status)).toEqual(
      ["QUOTED", "PENDING_APPROVAL", "FUNDED", "FULFILLING", "FULFILLED", "SETTLED"]);

    const tb = await trialBalance(orderId);
    expect(tb).toMatchObject({
      "escrow:USDC": 0n, "user_payable:USDC": 0n,
      "vault:USDC": q.totalUsdc, "fx_clearing:USDC": -q.totalUsdc,
      "fx_clearing:INR": q.grossPaise, "inr_float:INR": -q.itemPaise, "voucher_cost:INR": q.itemPaise,
      "voucher_sales:INR": -q.itemPaise, "fee_revenue:INR": -q.feePaise,
      "gst_payable:INR": -q.gstPaise, "tds_payable:INR": -q.tdsPaise,
    });
    await assertLedgerBalanced();

    const tds = await db.query("SELECT * FROM tds_records WHERE order_id = $1", [orderId]);
    expect(tds.rows[0]).toMatchObject({ financial_year: "2026-27", quarter: 3, tds_inr: "514", rate_bps: 100, consideration_inr: "51399" });
  });

  it("refund path FUNDED -> REFUNDING -> REFUNDED nets escrow to zero", async () => {
    const { orderId } = await newOrder(await makeUser(db));
    await walk(orderId, ["PENDING_APPROVAL", "FUNDED", "REFUNDING", "REFUNDED"]);
    const tb = await trialBalance(orderId);
    expect(tb).toEqual({ "escrow:USDC": 0n, "user_payable:USDC": 0n });
  });

  it("failure path FULFILLING -> FAILED -> REFUNDING -> REFUNDED", async () => {
    const { orderId } = await newOrder(await makeUser(db));
    await walk(orderId, ["PENDING_APPROVAL", "FUNDED", "FULFILLING", "FAILED", "REFUNDING", "REFUNDED"]);
    expect(await trialBalance(orderId)).toEqual({ "escrow:USDC": 0n, "user_payable:USDC": 0n });
    const r = await db.query("SELECT count(*)::int AS n FROM tds_records WHERE order_id = $1", [orderId]);
    expect(r.rows[0].n).toBe(0); // no TDS on a refunded order
  });

  it("expiry path PENDING_APPROVAL -> EXPIRED writes no ledger entries", async () => {
    const { orderId } = await newOrder(await makeUser(db));
    await walk(orderId, ["PENDING_APPROVAL", "EXPIRED"]);
    expect(await trialBalance(orderId)).toEqual({});
  });

  it("rejects illegal transitions and leaves no trace", async () => {
    const { orderId } = await newOrder(await makeUser(db));
    await expect(transitionOrder(db, { orderId, to: "SETTLED", actor: "test", now: later(2) }))
      .rejects.toBeInstanceOf(IllegalTransitionError);
    const e = await db.query("SELECT count(*)::int AS n FROM order_events WHERE order_id = $1", [orderId]);
    expect(e.rows[0].n).toBe(1);
  });

  it("never funds at a stale price", async () => {
    const { orderId } = await newOrder(await makeUser(db));
    await transitionOrder(db, { orderId, to: "PENDING_APPROVAL", actor: "test", now: later(2) });
    await expect(transitionOrder(db, { orderId, to: "FUNDED", actor: "test", now: later(60) }))
      .rejects.toBeInstanceOf(QuoteExpiredError);
    const s = await db.query("SELECT status FROM orders WHERE id = $1", [orderId]);
    expect(s.rows[0].status).toBe("PENDING_APPROVAL");
  });

  it("refuses to create an order from an expired quote", async () => {
    const user = await makeUser(db);
    const q = computeQuote({ userId: user, sku: "x", itemPaise: 100n, ratePaisePerUsdc: 8_850n,
      panPresent: true, priorAnnualConsiderationPaise: 0n, now: t0, tax, pricing });
    const quoteId = await saveQuote(db, q, tax);
    await expect(createOrder(db, { userId: user, quoteId, idempotencyKey: "k", now: later(61) }))
      .rejects.toBeInstanceOf(QuoteExpiredError);
  });

  it("createOrder is idempotent and a quote backs at most one order", async () => {
    const user = await makeUser(db);
    const { orderId, quoteId } = await newOrder(user, "same-key");
    const again = await createOrder(db, { userId: user, quoteId, idempotencyKey: "same-key", now: later(2) });
    expect(again).toEqual({ orderId, created: false });
    await expect(createOrder(db, { userId: user, quoteId, idempotencyKey: "other-key", now: later(2) }))
      .rejects.toThrow(/orders_quote_id_key/);
  });

  it("concurrent double-approval funds exactly once", async () => {
    const { orderId } = await newOrder(await makeUser(db));
    await transitionOrder(db, { orderId, to: "PENDING_APPROVAL", actor: "test", now: later(2) });
    const results = await Promise.allSettled(
      [0, 1, 2].map(() => transitionOrder(db, { orderId, to: "FUNDED", actor: "test", now: later(3) })));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const n = await db.query("SELECT count(DISTINCT txn_id)::int AS n FROM ledger_entries WHERE order_id = $1", [orderId]);
    expect(n.rows[0].n).toBe(1);
  });
});

describe("database guarantees", () => {
  it("rejects an unbalanced ledger transaction at commit", async () => {
    const c = await db.connect();
    try {
      await c.query("BEGIN");
      await c.query(`INSERT INTO ledger_entries (txn_id, account_id, currency, debit, memo)
                     SELECT gen_random_uuid(), id, 'USDC', 5, 'bad' FROM ledger_accounts WHERE code='vault'`);
      await expect(c.query("COMMIT")).rejects.toThrow(/unbalanced/);
    } finally { c.release(); }
  });

  it("ledger, order_events and audit_log are append-only", async () => {
    await expect(db.query("UPDATE ledger_entries SET memo = 'x'")).rejects.toThrow(/append-only/);
    await db.query("INSERT INTO audit_log (actor, action) VALUES ('test', 'probe')");
    await expect(db.query("UPDATE audit_log SET action = 'x'")).rejects.toThrow(/append-only/);
    await expect(db.query("DELETE FROM order_events")).rejects.toThrow(/append-only/);
    await expect(db.query("DELETE FROM ledger_entries")).rejects.toThrow(/append-only/);
  });

  it("migrations are idempotent", async () => {
    const { migrate } = await import("../src/db/migrate.js");
    expect(await migrate(db)).toEqual([]);
  });
});

describe("funding time vs observation time", () => {
  it("accepts FUNDED observed after expiry when the funding itself happened before expiry", async () => {
    const { orderId } = await newOrder(await makeUser(db));
    await transitionOrder(db, { orderId, to: "PENDING_APPROVAL", actor: "test", now: later(2) });
    await transitionOrder(db, { orderId, to: "FUNDED", actor: "chain", now: later(120), occurredAt: later(30) });
    const s = await db.query("SELECT status FROM orders WHERE id = $1", [orderId]);
    expect(s.rows[0].status).toBe("FUNDED");
  });
});
