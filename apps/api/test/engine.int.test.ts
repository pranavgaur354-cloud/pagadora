import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Db } from "../src/db/pool.js";
import { DomainError } from "../src/errors.js";
import { freshDb, makeAgent, makeEngine, makeUser } from "./helpers.js";

let db: Db;
beforeAll(async () => { db = await freshDb(); });
afterAll(async () => { await db.end(); });

const code = (p: Promise<unknown>) => p.then(() => "ok", (e) => (e instanceof DomainError ? e.code : `other:${e}`));

describe("OrderEngine", () => {
  it("quotes a ₹500 voucher with the M1 numbers and a 60s expiry", async () => {
    const now = new Date("2026-12-14T10:00:00Z");
    const p = await makeAgent(db, await makeUser(db));
    const q = await makeEngine(db, { now: () => now }).quote(p, "amazon-pay", 500);
    expect(q).toMatchObject({
      brand: "Amazon Pay", face_value_inr: 500, total_inr: 513.99, total_usdc: "5.807797", rate_inr_per_usdc: 88.5,
      lines: { item_inr: 500, fee_inr: 7.5, gst_on_fee_inr: 1.35, tds_inr: 5.14 }, expires_at: "2026-12-14T10:01:00.000Z",
    });
  });

  it("blocks users without KYC with KYC_REQUIRED", async () => {
    const userId = await makeUser(db);
    await db.query("UPDATE users SET kyc_status = 'PENDING' WHERE id = $1", [userId]);
    const p = await makeAgent(db, userId);
    expect(await code(makeEngine(db).quote(p, "amazon-pay", 500))).toBe("KYC_REQUIRED");
  });

  it("returns typed catalogue errors", async () => {
    const p = await makeAgent(db, await makeUser(db));
    const e = makeEngine(db);
    expect(await code(e.quote(p, "zomato", 500))).toBe("OUT_OF_STOCK");
    expect(await code(e.quote(p, "nope", 500))).toBe("NOT_FOUND");
    expect(await code(e.quote(p, "amazon-pay", 333))).toBe("INVALID_INPUT");
    expect(await code(e.quote(p, "amazon-pay", 5.5))).toBe("INVALID_INPUT");
  });

  it("refuses to quote when FX sources disagree", async () => {
    const p = await makeAgent(db, await makeUser(db));
    expect(await code(makeEngine(db, { secondaryRate: 9_500n }).quote(p, "amazon-pay", 500))).toBe("RATE_UNAVAILABLE");
  });

  it("places an order pending approval, with an intent naming the agent, and notifies the user", async () => {
    const sent: unknown[] = [];
    const e = makeEngine(db, { notifier: { async approvalRequested(u, a) { sent.push({ u, a }); } } });
    const p = await makeAgent(db, await makeUser(db), "Claude");
    const q = await e.quote(p, "swiggy", 250);
    const o = await e.placeOrder(p, q.quote_id, "idem-key-0001");
    expect(o).toMatchObject({ status: "PENDING_APPROVAL", approval_status: "pending", brand: "Swiggy", face_value_inr: 250 });
    expect(o.next_step).toMatch(/cannot approve/);
    const a = await db.query("SELECT summary, intent_hash FROM approvals WHERE order_id = $1", [o.order_id]);
    expect(a.rows[0].summary).toMatchObject({ merchant: "Swiggy", agent: { name: "Claude", scopes: ["catalog:read", "orders:create"] } });
    expect(a.rows[0].intent_hash).toHaveLength(32);
    expect(sent).toHaveLength(1);
  });

  it("is idempotent on the key and never reuses a quote", async () => {
    const e = makeEngine(db);
    const p = await makeAgent(db, await makeUser(db));
    const q = await e.quote(p, "amazon-pay", 100);
    const a = await e.placeOrder(p, q.quote_id, "idem-key-0002");
    const b = await e.placeOrder(p, q.quote_id, "idem-key-0002");
    expect(b.order_id).toBe(a.order_id);
    expect(await code(e.placeOrder(p, q.quote_id, "idem-key-0003"))).toBe("INVALID_INPUT");
    expect(await code(e.placeOrder(p, q.quote_id, "short"))).toBe("INVALID_INPUT");
  });

  it("rejects an expired quote with QUOTE_EXPIRED", async () => {
    let t = new Date("2026-12-14T10:00:00Z");
    const e = makeEngine(db, { now: () => t });
    const p = await makeAgent(db, await makeUser(db));
    const q = await e.quote(p, "amazon-pay", 100);
    t = new Date("2026-12-14T10:01:00Z");
    expect(await code(e.placeOrder(p, q.quote_id, "idem-key-0004"))).toBe("QUOTE_EXPIRED");
  });

  it("enforces lower first-order caps and counts pending orders", async () => {
    const e = makeEngine(db);
    const p = await makeAgent(db, await makeUser(db));
    const big = await e.quote(p, "amazon-pay", 5000);
    const err = await e.placeOrder(p, big.quote_id, "idem-key-0005").catch((x) => x as DomainError);
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).code).toBe("LIMIT_EXCEEDED");
    expect((err as DomainError).details).toMatchObject({ limit: "per-order", tier: "first_order" });

    const q1 = await e.quote(p, "amazon-pay", 1000);
    await e.placeOrder(p, q1.quote_id, "idem-key-0006");          // ₹1,027.98 of ₹2,000 daily used
    const q2 = await e.quote(p, "amazon-pay", 1000);
    expect(await code(e.placeOrder(p, q2.quote_id, "idem-key-0007"))).toBe("LIMIT_EXCEEDED");
    expect((await e.limits(p)).daily_remaining_inr).toBeCloseTo(2000 - 1027.98, 2);
  });

  it("only shows a user their own orders", async () => {
    const e = makeEngine(db);
    const alice = await makeAgent(db, await makeUser(db));
    const bob = await makeAgent(db, await makeUser(db));
    const q = await e.quote(alice, "amazon-pay", 100);
    const o = await e.placeOrder(alice, q.quote_id, "idem-key-0008");
    expect(await code(e.status(bob, o.order_id))).toBe("NOT_FOUND");
    const bq = await e.quote(bob, "amazon-pay", 100);
    expect(await code(e.placeOrder(alice, bq.quote_id, "idem-key-0009"))).toBe("NOT_FOUND");
  });
});
