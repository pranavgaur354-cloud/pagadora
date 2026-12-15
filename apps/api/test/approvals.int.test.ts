import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Keypair, Transaction } from "@solana/web3.js";
import type { Db } from "../src/db/pool.js";
import { ApprovalService } from "../src/approvals/approval-service.js";
import { DomainError } from "../src/errors.js";
import { FakeChain } from "./fake-chain.js";
import { freshDb, makeAgent, makeEngine, makeUser } from "./helpers.js";

let db: Db;
beforeAll(async () => { db = await freshDb(); });
afterAll(async () => { await db.end(); });

const ctx = { actor: "user:test", ip: "10.0.0.1", userAgent: "Phantom/1.0" };
const T0 = new Date("2026-12-14T10:00:00Z");

async function setup() {
  let now = T0;
  const clock = () => now;
  const chain = new FakeChain();
  const engine = makeEngine(db, { now: clock });
  const svc = new ApprovalService(db, chain, clock);
  const userId = await makeUser(db);
  const wallet = Keypair.generate().publicKey.toBase58();
  await db.query("INSERT INTO wallets (user_id, address, kind, siws_signature, screening_status) VALUES ($1,$2,'eoa','sig','PASSED')", [userId, wallet]);
  const p = await makeAgent(db, userId, "Claude");
  const q = await engine.quote(p, "amazon-pay", 500);
  const order = await engine.placeOrder(p, q.quote_id, `idem-${Math.random()}`);
  const { rows } = await db.query("SELECT id FROM approvals WHERE order_id = $1", [order.order_id]);
  const fundCorrectly = async () => {
    const r = await db.query("SELECT q.total_usdc, q.quote_hash FROM orders o JOIN quotes q ON q.id = o.quote_id WHERE o.id = $1", [order.order_id]);
    chain.fund(order.order_id, { user: wallet, amountUsdc: BigInt(r.rows[0].total_usdc), quoteHash: r.rows[0].quote_hash, status: "funded" });
  };
  return { svc, chain, engine, p, userId, wallet, orderId: order.order_id, approvalId: rows[0].id as string,
    setNow: (d: Date) => { now = d; }, fundCorrectly };
}

const status = async (orderId: string) =>
  (await db.query("SELECT o.status, a.status AS a FROM orders o JOIN approvals a ON a.order_id = o.id WHERE o.id = $1", [orderId])).rows[0];

describe("approval flow", () => {
  it("issues a tx only to a linked wallet, and records device and audit", async () => {
    const s = await setup();
    const res = await s.svc.transactionFor(s.approvalId, s.wallet, ctx);
    expect(res.message).toMatch(/Amazon Pay voucher ₹500 for 5.807797 USDC \(requested by Claude\)/);
    expect(s.chain.issued[0]).toMatchObject({ orderId: s.orderId, userWallet: s.wallet, amountUsdc: 5_807_797n });
    const a = await db.query("SELECT device, presented_wallet FROM approvals WHERE id = $1", [s.approvalId]);
    expect(a.rows[0]).toEqual({ device: "Phantom/1.0", presented_wallet: s.wallet });
    const log = await db.query("SELECT action FROM audit_log WHERE subject = $1", [`approval:${s.approvalId}`]);
    expect(log.rows.map((r) => r.action)).toContain("approval.presented");

    const stranger = Keypair.generate().publicKey.toBase58();
    await expect(s.svc.transactionFor(s.approvalId, stranger, ctx)).rejects.toMatchObject({ code: "WALLET_NOT_LINKED" });
  });

  it("funding on-chain approves and moves the order to FUNDED exactly once", async () => {
    const s = await setup();
    await s.fundCorrectly();
    await s.svc.sweep();
    expect(await status(s.orderId)).toEqual({ status: "FUNDED", a: "APPROVED" });
    await s.svc.sweep(); // no longer pending: cannot be processed twice
    const e = await db.query("SELECT to_status, actor FROM order_events WHERE order_id = $1 ORDER BY id", [s.orderId]);
    expect(e.rows.map((r) => r.to_status)).toEqual(["QUOTED", "PENDING_APPROVAL", "FUNDED"]);
    await expect(s.svc.transactionFor(s.approvalId, s.wallet, ctx)).rejects.toMatchObject({ code: "APPROVAL_CLOSED" });
  });

  it("expires only after quote expiry plus a skew buffer, and refuses stale tx requests", async () => {
    const s = await setup();
    s.setNow(new Date(T0.getTime() + 61_000));
    await expect(s.svc.transactionFor(s.approvalId, s.wallet, ctx)).rejects.toMatchObject({ code: "QUOTE_EXPIRED" });
    await s.svc.sweep();
    expect(await status(s.orderId)).toEqual({ status: "PENDING_APPROVAL", a: "PENDING" }); // within buffer: a tx may still land
    s.setNow(new Date(T0.getTime() + 95_000));
    await s.svc.sweep();
    expect(await status(s.orderId)).toEqual({ status: "EXPIRED", a: "EXPIRED" });
  });

  it("a tx that landed just before expiry still counts as approved", async () => {
    const s = await setup();
    await s.fundCorrectly();
    s.setNow(new Date(T0.getTime() + 120_000)); // watcher notices late; chain accepted it at T0+30s
    await s.svc.sweep();
    expect(await status(s.orderId)).toEqual({ status: "FUNDED", a: "APPROVED" });
  });

  it("rejection closes the order unless the wallet already funded it", async () => {
    const s = await setup();
    await s.svc.reject(s.approvalId, s.userId, ctx);
    expect(await status(s.orderId)).toEqual({ status: "EXPIRED", a: "REJECTED" });

    const t = await setup();
    await t.fundCorrectly();
    await t.svc.reject(t.approvalId, t.userId, ctx);
    expect(await status(t.orderId)).toEqual({ status: "FUNDED", a: "APPROVED" });
  });

  it("another user cannot reject my approval", async () => {
    const s = await setup();
    const other = await makeUser(db);
    await expect(s.svc.reject(s.approvalId, other, ctx)).rejects.toBeInstanceOf(DomainError);
  });

  it("flags an on-chain order that does not match the quote instead of accepting it", async () => {
    const s = await setup();
    s.chain.fund(s.orderId, { user: s.wallet, amountUsdc: 1n, quoteHash: Buffer.alloc(32), status: "funded" });
    expect((await s.svc.sweep()).mismatched).toBeGreaterThanOrEqual(1);
    expect(await status(s.orderId)).toEqual({ status: "PENDING_APPROVAL", a: "PENDING" });
  });

  it("relays only the exact tx it issued", async () => {
    const s = await setup();
    const { transaction } = await s.svc.transactionFor(s.approvalId, s.wallet, ctx);
    expect(await s.svc.submitSigned(s.approvalId, transaction, ctx)).toBe("broadcast-sig");

    const tampered = Transaction.from(Buffer.from(transaction, "base64"));
    tampered.feePayer = Keypair.generate().publicKey;
    const bad = tampered.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64");
    await expect(s.svc.submitSigned(s.approvalId, bad, ctx)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(s.chain.broadcasts).toHaveLength(1);
  });

  it("lists only the user's live pending approvals", async () => {
    const s = await setup();
    expect((await s.svc.listPending(s.userId)).map((r: { id: string }) => r.id)).toEqual([s.approvalId]);
    s.setNow(new Date(T0.getTime() + 61_000));
    expect(await s.svc.listPending(s.userId)).toEqual([]);
  });
});
